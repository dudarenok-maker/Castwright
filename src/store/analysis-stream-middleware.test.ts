/* Pairs with docs/features/archive/32-sticky-analysis.md.

   Pre-D1 this file pinned only the pause-bridge: setPaused →
   api.pauseAnalysis. D1 grew the middleware into a full reconcile
   loop with openHandle / closeHandle, so this test file pins both
   limbs:

   1. Pause-bridge: setPaused fires api.pauseAnalysis AND closes the
      local handle (the second part is new — the middleware now owns
      its own SSE that needs tearing down on pause).

   2. First-tick opens the handle: the middleware does NOT fire its
      SSE on setActiveStream (that would race the view's start-decision
      POST). Instead, the first applyAnalysisSnapshotTick — proof the
      view's POST landed and the server-side job is alive — opens the
      subscribe-only SSE.

   3. Terminal events close the handle: clearActiveStream (result),
      setHalted (any halted code), setPaused (already covered).

   4. Cross-manuscript displacement: a setActiveStream for a different
      manuscriptId aborts the old handle; the new one opens on its own
      first tick. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureStore, type Middleware } from '@reduxjs/toolkit';
import { analysisSlice, analysisActions, type AnalysisStreamSnapshot } from './analysis-slice';
import { notificationsSlice, notificationsActions } from './notifications-slice';
import { castSlice, castActions } from './cast-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { manuscriptActions } from './manuscript-slice';
import type { Character } from '../lib/types';

const pauseAnalysisSpy = vi.fn().mockResolvedValue(undefined);
const analyseManuscriptMock = vi.fn();
const runAnalysisForChaptersMock = vi.fn();
const getAnalysisStateMock = vi.fn();
const getBookStateMock = vi.fn();
/* #3967 — the signal each getBookState call was handed, in call order. */
const bookStateSignals: Array<AbortSignal | undefined> = [];
const analysisStateSignals: Array<AbortSignal | undefined> = [];

vi.mock('../lib/api', () => {
  /* Re-derive AnalysisError inside the factory so `e instanceof AnalysisError`
     in the middleware lines up with what tests throw. Vitest hoists vi.mock
     to the top of the file, so the class must be defined here (referencing
     a top-level class would hit a TDZ error). Shape mirrors the
     `AnalysisError` class in src/lib/api.ts — same positional constructor
     (message, code, detail?, prevCharCount?, nextCharCount?, remediation?,
     fixes? — the 7th, #3084 F7). */
  class AnalysisError extends Error {
    code: string;
    detail?: string;
    prevCharCount?: number;
    nextCharCount?: number;
    remediation?: string;
    fixes?: { label: string; settingKey?: string; wikiPage?: string }[];
    constructor(
      message: string,
      code: string,
      detail?: string,
      prev?: number,
      next?: number,
      remediation?: string,
      fixes?: { label: string; settingKey?: string; wikiPage?: string }[],
    ) {
      super(message);
      this.name = 'AnalysisError';
      this.code = code;
      this.detail = detail;
      this.prevCharCount = prev;
      this.nextCharCount = next;
      this.remediation = remediation;
      this.fixes = fixes;
    }
  }
  return {
    api: {
      pauseAnalysis: (args: { manuscriptId: string }) => pauseAnalysisSpy(args),
      analyseManuscript: (manuscriptId: string, opts: unknown) =>
        analyseManuscriptMock(manuscriptId, opts),
      runAnalysisForChapters: (manuscriptId: string, chapterIds: number[], opts: unknown) =>
        runAnalysisForChaptersMock(manuscriptId, chapterIds, opts),
      getAnalysisState: (bookId: string, signal?: AbortSignal) => {
        analysisStateSignals.push(signal);
        return getAnalysisStateMock(bookId);
      },
      getBookState: (bookId: string, signal?: AbortSignal) => {
        bookStateSignals.push(signal);
        return getBookStateMock(bookId);
      },
    },
    AnalysisError,
  };
});

import { analysisStreamMiddleware } from './analysis-stream-middleware';
import { selectAnalysisRunningForBook, selectBookHasForegroundWork } from './analysis-substage-selectors';
import { AnalysisError } from '../lib/api';
import { ANALYSIS_STREAM_FAILED, ANALYSIS_STREAM_NO_RESULT } from '../lib/analysis-stream-codes';

interface CapturedAnalysisCall {
  manuscriptId: string;
  kind: 'main' | 'subset';
  chapterIds?: number[];
  signal: AbortSignal;
  onPhase?: (e: { phaseId: number; progress: number; analysisEngine?: 'local' | 'openai' | 'gemini'; analysisGpu?: string }) => void;
  onEta?: (e: { remainingMs: number }) => void;
  onSeriesPrior?: (e: { count: number; names: string[] }) => void;
  onHeartbeat?: (e: unknown) => void;
  onWarning?: (w: { code: string; message: string }) => void;
  onCastUpdate?: (e: { characters: Character[] }) => void;
  resolve: () => void;
  reject: (e: unknown) => void;
}

let captured: CapturedAnalysisCall[] = [];

function lastCall(): CapturedAnalysisCall {
  const c = captured[captured.length - 1];
  if (!c) throw new Error('expected at least one api.analyseManuscript call');
  return c;
}

const baseSnapshot: AnalysisStreamSnapshot = {
  bookId: 'b1',
  manuscriptId: 'm1',
  phaseId: 0,
  phaseLabel: 'Detecting characters',
  phaseProgress: 0,
  remainingMs: null,
  lastTickAt: 1,
  state: 'running',
};

function buildStore() {
  return configureStore({
    reducer: { analysis: analysisSlice.reducer, notifications: notificationsSlice.reducer },
    middleware: (getDefault) => getDefault().concat(analysisStreamMiddleware),
  });
}

beforeEach(() => {
  pauseAnalysisSpy.mockClear();
  analyseManuscriptMock.mockReset();
  runAnalysisForChaptersMock.mockReset();
  getAnalysisStateMock.mockReset();
  getBookStateMock.mockReset();
  bookStateSignals.length = 0;
  analysisStateSignals.length = 0;
  getBookStateMock.mockResolvedValue({ state: { castConfirmed: false } });
  captured = [];
  const makeImpl =
    (kindMarker: 'main' | 'subset') =>
    (
      manuscriptId: string,
      chapterIdsOrOpts: number[] | { signal: AbortSignal },
      maybeOpts?: {
        signal: AbortSignal;
        onPhase?: (e: { phaseId: number; progress: number; analysisEngine?: 'local' | 'openai' | 'gemini'; analysisGpu?: string }) => void;
        onEta?: (e: { remainingMs: number }) => void;
        onSeriesPrior?: (e: { count: number; names: string[] }) => void;
        onHeartbeat?: (e: unknown) => void;
        onWarning?: (w: { code: string; message: string }) => void;
        onCastUpdate?: (e: { characters: Character[] }) => void;
      },
    ) => {
      const opts = (kindMarker === 'subset' ? maybeOpts : chapterIdsOrOpts) as {
        signal: AbortSignal;
        onPhase?: (e: { phaseId: number; progress: number; analysisEngine?: 'local' | 'openai' | 'gemini'; analysisGpu?: string }) => void;
        onEta?: (e: { remainingMs: number }) => void;
        onSeriesPrior?: (e: { count: number; names: string[] }) => void;
        onHeartbeat?: (e: unknown) => void;
        onWarning?: (w: { code: string; message: string }) => void;
        onCastUpdate?: (e: { characters: Character[] }) => void;
      };
      const chapterIds = kindMarker === 'subset' ? (chapterIdsOrOpts as number[]) : undefined;
      return new Promise<void>((resolve, reject) => {
        const entry: CapturedAnalysisCall = {
          manuscriptId,
          kind: kindMarker,
          chapterIds,
          signal: opts.signal,
          onPhase: opts.onPhase,
          onEta: opts.onEta,
          onSeriesPrior: opts.onSeriesPrior,
          onHeartbeat: opts.onHeartbeat,
          onWarning: opts.onWarning,
          onCastUpdate: opts.onCastUpdate,
          resolve: () => resolve(),
          reject: (e: unknown) => reject(e),
        };
        captured.push(entry);
        opts.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };
  analyseManuscriptMock.mockImplementation(makeImpl('main'));
  runAnalysisForChaptersMock.mockImplementation(makeImpl('subset'));
});

describe('analysisStreamMiddleware — pause-bridge (pre-D1 contract, still pinned)', () => {
  it('fires api.pauseAnalysis when the slice flips to paused', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.setPaused({ manuscriptId: 'm1' }));
    expect(pauseAnalysisSpy).toHaveBeenCalledTimes(1);
    expect(pauseAnalysisSpy).toHaveBeenCalledWith({ manuscriptId: 'm1' });
  });

  it('does NOT fire api.pauseAnalysis for non-pause actions', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 1,
        phaseProgress: 0.5,
      }),
    );
    store.dispatch(
      analysisActions.setHalted({ manuscriptId: 'm1', code: 'unknown', message: 'x' }),
    );
    store.dispatch(analysisActions.clearActiveStream());
    expect(pauseAnalysisSpy).not.toHaveBeenCalled();
  });

  it('does NOT fire when setPaused payload is missing a manuscriptId (defense vs malformed dispatch)', () => {
    const store = buildStore();
    store.dispatch({ type: analysisActions.setPaused.type, payload: {} });
    expect(pauseAnalysisSpy).not.toHaveBeenCalled();
  });

  it('passes through to subsequent middleware / reducers — setPaused still updates the slice state', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.setPaused({ manuscriptId: 'm1' }));
    expect(store.getState().analysis.activeStream?.state).toBe('paused');
  });
});

describe('analysisStreamMiddleware — middleware-owned SSE (D1)', () => {
  it('does NOT open the handle on setActiveStream alone (waits for first tick)', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    expect(analyseManuscriptMock).not.toHaveBeenCalled();
  });

  it('opens the handle on the first applyAnalysisSnapshotTick', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(analyseManuscriptMock).toHaveBeenCalledTimes(1);
    const args = analyseManuscriptMock.mock.calls[0];
    expect(args[0]).toBe('m1');
    const opts = args[1] as {
      signal: AbortSignal;
      model?: string;
      fresh?: boolean;
      allowStage1Shrink?: boolean;
    };
    /* Subscribe-only: middleware MUST NOT pass start-decision opts.
       The view's POST owns those. */
    expect(opts.model).toBeUndefined();
    expect(opts.fresh).toBeUndefined();
    expect(opts.allowStage1Shrink).toBeUndefined();
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('does NOT re-open the handle on subsequent ticks for the same manuscriptId', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.2,
      }),
    );
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 1,
        phaseProgress: 0.0,
      }),
    );
    expect(analyseManuscriptMock).toHaveBeenCalledTimes(1);
  });

  it('stays open across slice-irrelevant actions (no close on noise)', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(captured).toHaveLength(1);
    /* Dispatch a series of additional ticks (simulating live SSE events
       from the view's path); the handle should not be torn down. */
    for (let i = 0; i < 5; i++) {
      store.dispatch(
        analysisActions.applyAnalysisSnapshotTick({
          manuscriptId: 'm1',
          phaseId: 0,
          phaseProgress: 0.1 + i * 0.1,
          lastTickAt: 1000 + i,
        }),
      );
    }
    expect(captured[0]?.signal.aborted).toBe(false);
  });

  it('closes the handle on setPaused (aborts the SSE in addition to the pause API call)', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(captured[0]?.signal.aborted).toBe(false);
    store.dispatch(analysisActions.setPaused({ manuscriptId: 'm1' }));
    expect(captured[0]?.signal.aborted).toBe(true);
    expect(pauseAnalysisSpy).toHaveBeenCalledTimes(1);
  });

  it('closes the handle on clearActiveStream (terminal success)', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    store.dispatch(analysisActions.clearActiveStream());
    expect(captured[0]?.signal.aborted).toBe(true);
  });

  it('closes the handle on setHalted (any halted code)', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    store.dispatch(
      analysisActions.setHalted({
        manuscriptId: 'm1',
        code: 'attribution_drift',
        message: 'x',
      }),
    );
    expect(captured[0]?.signal.aborted).toBe(true);
  });

  it('dispatches phase ticks from the SSE onPhase callback', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    lastCall().onPhase?.({ phaseId: 1, progress: 0.42 });
    const snap = store.getState().analysis.activeStream;
    expect(snap?.phaseId).toBe(1);
    expect(snap?.phaseProgress).toBeCloseTo(0.42);
    /* phaseLabel comes from ANALYSIS_PHASES (id 1 = "Parsing and attribution"). */
    expect(snap?.phaseLabel).toBe('Parsing and attribution');
  });

  it('#3084 wave 3d review pass 4 (J) — a phase event naming the run engine after a fallback switch updates the snapshot engine/gpu', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream({ ...baseSnapshot, engine: 'openai', gpu: 'none' }));
    /* The view's first tick lets the middleware attach its own subscription. */
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    lastCall().onPhase?.({ phaseId: 0, progress: 0.3, analysisEngine: 'local' });
    expect(store.getState().analysis.activeStream).toMatchObject({ engine: 'local', gpu: undefined });
  });

  it('dispatches ETA ticks from the SSE onEta callback', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    lastCall().onEta?.({ remainingMs: 12345 });
    expect(store.getState().analysis.activeStream?.remainingMs).toBe(12345);
  });

  it('dispatches setSeriesPrior from the SSE onSeriesPrior callback', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    lastCall().onSeriesPrior?.({ count: 3, names: ['Wren', 'Marlow', 'Maerin'] });
    const snap = store.getState().analysis.activeStream;
    expect(snap?.seriesPrior).toEqual({ count: 3, names: ['Wren', 'Marlow', 'Maerin'] });
  });

  /* #3084 pass-3 — the non-story overflow advisory must reach the user with
     NO Analysing view mounted: the middleware's stream is the only consumer
     once the user navigates away. */
  const NONSTORY = {
    code: 'analyzer-reasoning-overflow-nonstory',
    message: 'Front-matter detection fell back for this run.',
  };
  const openMain = () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }),
    );
    return store;
  };

  it('delivers the non-story overflow warning as a warn toast with no view mounted (#3084)', () => {
    const store = openMain();
    lastCall().onWarning?.(NONSTORY);
    expect(store.getState().notifications.toasts).toHaveLength(1);
    expect(store.getState().notifications.toasts[0]).toMatchObject({
      kind: 'warn',
      dedupeKey: NONSTORY.code,
      message: NONSTORY.message,
    });
  });

  it('delivers it on the subset route too, and ignores any other warning code (the view owns them)', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream({ ...baseSnapshot, kind: 'subset', subsetChapterIds: [3] }));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }),
    );
    lastCall().onWarning?.({ code: 'some-other-warning', message: 'x' });
    expect(store.getState().notifications.toasts).toHaveLength(0);
    lastCall().onWarning?.(NONSTORY);
    expect(store.getState().notifications.toasts).toHaveLength(1);
  });

  it('a view push plus a middleware push of the same warning collapse to ONE toast', () => {
    const store = openMain();
    /* What analysing.tsx's own onWarning pushes. */
    store.dispatch(
      notificationsActions.pushToast({ kind: 'warn', message: NONSTORY.message, dedupeKey: NONSTORY.code }),
    );
    lastCall().onWarning?.(NONSTORY);
    expect(store.getState().notifications.toasts).toHaveLength(1);
  });

  it('clears the snapshot when the SSE resolves cleanly (terminal result)', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    lastCall().resolve();
    /* Let the catch/then chain settle. */
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().analysis.activeStream).toBeNull();
  });

  it('flips state to paused when the SSE rejects with AnalysisError code=aborted', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    lastCall().reject(new AnalysisError('paused', 'aborted'));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().analysis.activeStream?.state).toBe('paused');
    /* The setPaused dispatch closes the handle via the PAUSE_TYPE hook —
       the catch branch has no explicit closeHandle() of its own. */
    expect(captured[0]?.signal.aborted).toBe(true);
  });

  it('flips state to halted when the SSE rejects with AnalysisError code=attribution_drift', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    lastCall().reject(new AnalysisError('drift', 'attribution_drift'));
    await Promise.resolve();
    await Promise.resolve();
    const snap = store.getState().analysis.activeStream;
    expect(snap?.state).toBe('halted');
    expect(snap?.haltCode).toBe('attribution_drift');
    /* The setHalted dispatch closes the handle via the HALTED_TYPE hook. */
    expect(captured[0]?.signal.aborted).toBe(true);
  });

  /* #3084 F7 — the reasoning-overflow toast is pushed from HERE, not from
     analysing.tsx (this stream survives navigation; the view's aborts on
     unmount). Mutation: delete `fixes: e.fixes` from the
     `analyzer-reasoning-overflow` arm of the ternary below → the first test
     reddens (toasts[0].fixes is undefined). The second test stays green
     under that mutation — deliberately: it proves the wiring did not leak
     into a code that must never carry fixes, which is why both exist. */
  it('a reasoning-overflow AnalysisError pushes ONE toast carrying fixes under dedupeKey analysis-stream (#3084 F7)', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }),
    );
    const fixes = [
      { label: 'Raise Ollama num_ctx (the binding limit)', settingKey: 'analyzer.ollama.numCtx' },
    ];
    lastCall().reject(
      new AnalysisError(
        'boom',
        'analyzer-reasoning-overflow',
        undefined,
        undefined,
        undefined,
        undefined,
        fixes,
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
    const toasts = store.getState().notifications.toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ kind: 'error', dedupeKey: 'analysis-stream', fixes });
    /* The halted-run snapshot carries the same list, so the analysing view
       still renders "How to fix" after navigating back in this session. */
    expect(store.getState().analysis.activeStream?.haltFixes).toEqual(fixes);
  });

  it('a non-reasoning-overflow AnalysisError still pushes the plain toast, with no fixes field (unchanged behaviour)', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }),
    );
    lastCall().reject(new AnalysisError('drift', 'attribution_drift'));
    await Promise.resolve();
    await Promise.resolve();
    const toasts = store.getState().notifications.toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.fixes).toBeUndefined();
  });

  /* #3084 F7 — the same terminal frame reaches BOTH the analysing view's SSE
     and this middleware's. When the view's catch dispatches setHalted first,
     the HALTED_TYPE hook closes this handle and the middleware's own copy of
     the error becomes a swallowed AbortError — so the toast must be pushed by
     the hook. Mutation: delete the `overflowToast(...)` dispatch in the
     HALTED_TYPE hook and the "view first" case reddens (0 toasts). The
     "middleware first" case is the control and stays green. Both orders must
     yield exactly ONE toast with the SAME message. */
  describe.each([
    ['middleware first', false],
    ['view first', true],
  ])('reasoning-overflow toast, %s (#3084 F7)', (_label, viewFirst) => {
    it('pushes exactly one toast carrying fixes and the error message', async () => {
      const store = buildStore();
      store.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store.dispatch(
        analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }),
      );
      const fixes = [
        { label: 'Raise Ollama num_ctx (the binding limit)', settingKey: 'analyzer.ollama.numCtx' },
      ];
      const halt = () =>
        store.dispatch(
          analysisActions.setHalted({
            manuscriptId: 'm1',
            code: 'analyzer-reasoning-overflow',
            message: 'boom',
            fixes,
          }),
        );
      const failStream = async () => {
        lastCall().reject(
          new AnalysisError(
            'boom',
            'analyzer-reasoning-overflow',
            undefined,
            undefined,
            undefined,
            undefined,
            fixes,
          ),
        );
        await new Promise((r) => setTimeout(r, 0));
      };
      if (viewFirst) {
        halt();
        await failStream();
      } else {
        await failStream();
        halt();
      }
      const toasts = store.getState().notifications.toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({
        kind: 'error',
        message: 'boom',
        dedupeKey: 'analysis-stream',
        fixes,
      });
    });
  });

  it('does NOT poison the snapshot when an AbortError surfaces from the SSE (clean cancel)', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    /* setPaused aborts the SSE — the rejection lands as an AbortError
       (the fetch consumer surfaces it that way). The middleware must
       swallow it; setPaused already updated state to 'paused' via
       next(action) before the abort fired, and any subsequent
       dispatch in the catch would clobber the paused state. */
    store.dispatch(analysisActions.setPaused({ manuscriptId: 'm1' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().analysis.activeStream?.state).toBe('paused');
  });

  describe('connection-level failures on the middleware\'s own SSE (#3198)', () => {
    /* The middleware's subscribe stream is a SECOND connection alongside
       the view's. What its failure means depends on the code api.ts
       attached (src/lib/analysis-stream-codes.ts):

       - `stream_no_result` — a clean 200 that ended with no `result`
         frame. Says nothing about the run (the subset route ends this way
         by design; the main route broadcasts every final frame to every
         subscriber), so it must be a QUIET close: no halt, no toast, and
         the next tick re-subscribes. Round 5 stamped a fabricated 500 on
         this case and halted — permanently, since ticks never rewrote
         `state` — painting a live run as dead (pass 5, 🔴 17).
       - `stream_failed` (non-2xx on the subscribe POST) and any plain
         Error (fetch rejection, truncated frame) — terminal for THIS
         connection: halt + toast, because when the view is unmounted this
         is the only connection there is (pass 4, 🔴 10). If the view's
         connection is in fact alive, its next tick lifts the halt (slice
         heal, tested below).

       Each test names the mutation that reddens it; a test that stays
       green under its own mutation is the defect this file has shipped
       before (pass 5, 🟠 19). */

    async function openAndReject(
      kind: 'main' | 'subset',
      err: unknown,
    ): Promise<{ store: ReturnType<typeof buildStore>; first: CapturedAnalysisCall }> {
      const store = buildStore();
      store.dispatch(
        analysisActions.setActiveStream(
          kind === 'subset' ? { ...baseSnapshot, kind: 'subset', subsetChapterIds: [4] } : baseSnapshot,
        ),
      );
      store.dispatch(
        analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }),
      );
      const first = captured[0]!;
      first.reject(err);
      await Promise.resolve();
      await Promise.resolve();
      return { store, first };
    }

    it.each(['main', 'subset'] as const)(
      '%s route: a clean end without a result (stream_no_result) is a quiet close — no halt, no toast, re-subscribes on the next tick',
      async (kind) => {
        /* Mutation: delete the `ANALYSIS_STREAM_NO_RESULT` branch in the
           middleware's catch → falls into the generic AnalysisError branch →
           `state` reads 'halted' and a toast lands → red. */
        const { store, first } = await openAndReject(
          kind,
          new AnalysisError('Analysis stream ended without a result event.', ANALYSIS_STREAM_NO_RESULT),
        );
        expect(first.signal.aborted).toBe(true);
        const snap = store.getState().analysis.activeStream;
        expect(snap?.state).toBe('running');
        expect(snap?.haltCode).toBeUndefined();
        expect(store.getState().notifications.toasts).toHaveLength(0);
        /* Reconnect path intact: the next tick re-opens because the handle
           was closed (pass 3, 🟠 3 — a silent branch that forgets
           closeHandle() never re-subscribes again). */
        store.dispatch(
          analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.2 }),
        );
        expect(captured).toHaveLength(2);
        expect(captured[1]?.kind).toBe(kind);
      },
    );

    it('a non-2xx subscribe POST (stream_failed) is terminal: halted with the real reason + one toast', async () => {
      /* Mutation: widen the quiet-close branch to `e.code === ANALYSIS_STREAM_FAILED`
         as well → state stays 'running', no toast → red. This is the
         classification boundary: a clean no-result end is quiet, a refused
         POST is not. */
      const { store, first } = await openAndReject(
        'main',
        new AnalysisError('Analysis stream failed (500).', ANALYSIS_STREAM_FAILED),
      );
      expect(first.signal.aborted).toBe(true);
      const snap = store.getState().analysis.activeStream;
      expect(snap?.state).toBe('halted');
      expect(snap?.haltCode).toBe(ANALYSIS_STREAM_FAILED);
      expect(snap?.haltReason).toBe('Analysis stream failed (500).');
      expect(store.getState().notifications.toasts).toHaveLength(1);
    });

    it('a plain Error (fetch rejection / truncated frame) is terminal: halted as stream_failed + one toast, handle closed', async () => {
      /* Mutation: delete the plain-Error fallthrough at the end of the
         middleware's catch (restore a bare `closeHandle()`) → `state` stays
         'running', `haltCode` undefined, 0 toasts → red. This is the branch
         pass 5 measured as uncovered (🟠 19 item 2), and the behaviour
         pass 4 found silenced (🔴 10). */
      const { store, first } = await openAndReject('main', new TypeError('Failed to fetch'));
      expect(first.signal.aborted).toBe(true);
      const snap = store.getState().analysis.activeStream;
      expect(snap?.state).toBe('halted');
      expect(snap?.haltCode).toBe(ANALYSIS_STREAM_FAILED);
      expect(snap?.haltReason).toBe('Failed to fetch');
      const toasts = store.getState().notifications.toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({ kind: 'error', message: 'Failed to fetch' });
    });

    it('a live tick after a connection-level halt lifts it and re-subscribes (the halt is not permanent)', async () => {
      /* PROBE_K from pass 5, as a test: fail the middleware's socket, then
         deliver the ticks the view's own healthy SSE would. The run is
         provably alive, so the snapshot must read 'running' again — with the
         stale haltReason gone — and the middleware must have re-opened.
         Mutation: delete the `ANALYSIS_STREAM_FAILED` heal in
         applyAnalysisSnapshotTick → `state` stays 'halted' after four
         advancing ticks → red. */
      const { store } = await openAndReject('main', new TypeError('Failed to fetch'));
      expect(store.getState().analysis.activeStream?.state).toBe('halted');
      for (let i = 1; i <= 4; i++) {
        store.dispatch(
          analysisActions.applyAnalysisSnapshotTick({
            manuscriptId: 'm1',
            phaseId: 1,
            phaseProgress: i * 0.2,
            lastTickAt: 1000 + i,
          }),
        );
      }
      const snap = store.getState().analysis.activeStream;
      expect(snap?.state).toBe('running');
      expect(snap?.haltCode).toBeUndefined();
      expect(snap?.haltReason).toBeUndefined();
      expect(snap?.phaseId).toBe(1);
      expect(snap?.phaseProgress).toBeCloseTo(0.8);
      /* Re-subscribed on the first of those ticks (handle was closed by the
         HALTED_TYPE hook), and only once. */
      expect(captured).toHaveLength(2);
    });

    it('a tick does NOT lift an analyzer-level halt (attribution_drift is a verdict on the run, not on a socket)', async () => {
      /* Control for the heal above: only ANALYSIS_STREAM_FAILED is lifted.
         Mutation: drop the `haltCode === ANALYSIS_STREAM_FAILED` term from the
         heal → this reads 'running' → red. */
      const { store } = await openAndReject('main', new AnalysisError('drift', 'attribution_drift'));
      store.dispatch(
        analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 1, phaseProgress: 0.5 }),
      );
      const snap = store.getState().analysis.activeStream;
      expect(snap?.state).toBe('halted');
      expect(snap?.haltCode).toBe('attribution_drift');
    });

    it('does NOT oscillate halted→running→halted on every tick under persistent failure (#3172 finding 27)', async () => {
      /* PROBE_M from pass 6: persistent middleware-side failure (the socket keeps
         failing on every reconnect attempt) paired with a healthy view socket
         that keeps ticking should NOT flip the card halted/streaming on every
         single tick. Without damping, the cycle is:
         1. first tick: open fails, dispatch halt
         2. second tick: heal lifts halt, re-open fails, dispatch halt
         3. third tick: heal lifts halt, re-open fails, dispatch halt
         ...repeat forever, yielding 6 complete cycles + 7 POSTs in just 6 ticks.
         With damping, the second failure should NOT immediately re-open on the
         next tick, so the halt survives briefly and the oscillation stops. */
      vi.useFakeTimers();
      try {
        const store = buildStore();
        store.dispatch(analysisActions.setActiveStream(baseSnapshot));
        store.dispatch(
          analysisActions.applyAnalysisSnapshotTick({
            manuscriptId: 'm1',
            phaseId: 0,
            phaseProgress: 0.1,
          }),
        );
        expect(captured).toHaveLength(1);
        /* First open fails immediately. */
        lastCall().reject(new TypeError('Failed to fetch'));
        await Promise.resolve();
        await Promise.resolve();
        expect(store.getState().analysis.activeStream?.state).toBe('halted');
        expect(captured).toHaveLength(1); // only the failed open

        /* First tick AFTER the heal — middleware should NOT immediately re-open
           on the very next tick if the reopen fails again within a short window.
           With damping, we expect at most one re-open attempt on the first
           healing tick, then the damping window prevents further retries on
           subsequent ticks. */
        for (let i = 0; i < 6; i++) {
          const prevCapturedCount = captured.length;
          store.dispatch(
            analysisActions.applyAnalysisSnapshotTick({
              manuscriptId: 'm1',
              phaseId: 0,
              phaseProgress: 0.1 + i * 0.05,
              lastTickAt: 1000 + i,
            }),
          );
          const healedState = store.getState().analysis.activeStream;
          expect(healedState?.state, `tick ${i}: state should be healed`).toBe('running');

          if (captured.length > prevCapturedCount) {
            /* If there was a new open attempt, it will fail; reject it. */
            const lastCall = captured[captured.length - 1]!;
            lastCall.reject(new TypeError('Failed to fetch'));
            await Promise.resolve();
            await Promise.resolve();
          }
          /* Don't advance time — stay within the damping window. This simulates
             rapid ticks within the damping period. Without damping, the middleware
             would try to reopen on every single tick (7 total: 1 initial + 6).
             With damping, it should try again only on the first healing tick (so
             2 total: 1 initial + 1 after heal), then skip subsequent ticks. */
        }

        /* Without damping, we'd see 6 more POST attempts (one per tick) for 7 total.
           With damping set to skip 2 ticks after failure, we skip ticks 1-2, then try again
           on tick 3, which fails and resets the damping. So we expect: 1 initial + 1 after
           first heal + 1 more after damping expires = 3 total. The key is that we're NOT
           oscillating on every tick (7 total). */
        expect(captured.length, `Should significantly dampen oscillation; without damping would see 7 attempts`).toBeLessThan(6);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('handles cross-manuscript displacement (close old handle, open new on first tick)', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(captured).toHaveLength(1);
    const firstSignal = captured[0]?.signal;

    /* New analysis on a different manuscript. setActiveStream lands;
       middleware closes the old handle. New handle opens on its own
       first tick. */
    store.dispatch(
      analysisActions.setActiveStream({ ...baseSnapshot, manuscriptId: 'm2', bookId: 'b2' }),
    );
    expect(firstSignal?.aborted).toBe(true);
    expect(captured).toHaveLength(1); // no new SSE yet

    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm2',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(captured).toHaveLength(2);
    expect(captured[1]?.manuscriptId).toBe('m2');
  });

  it('does NOT clear the snapshot when a displaced handle resolves late', async () => {
    /* Regression: when the old run's SSE eventually resolves AFTER
       the slice has already moved on to a new manuscript, the late
       clearActiveStream dispatch must not poison the new snapshot.
       Same shape as the abort displacement above but for clean
       resolution. */
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    const firstCall = lastCall();
    /* Displace: new manuscript snapshot. Middleware aborts the old
       SSE — the AbortError catches in the IIFE swallow it. */
    store.dispatch(
      analysisActions.setActiveStream({ ...baseSnapshot, manuscriptId: 'm2', bookId: 'b2' }),
    );
    /* Resolve the OLD call cleanly (simulating a race where the server
       sent `result` just before our abort landed). The middleware
       must notice it's been displaced and NOT clear the m2 snapshot. */
    firstCall.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const snap = store.getState().analysis.activeStream;
    expect(snap?.manuscriptId).toBe('m2');
  });
});

describe('analysisStreamMiddleware — subset-retry route (plan 32 follow-up)', () => {
  /* The main route's sticky behaviour landed in D1; subset retries
     followed the same in-flight-map shape on the server but the
     middleware only knew the main route. Result: a navigation away
     mid-subset-retry would have the middleware's subscribe POST land
     on the main route's dispatcher and either join the wrong job or
     start a fresh main run. These specs pin the corrected behaviour:
     when the snapshot carries kind === 'subset', the middleware
     subscribes via api.runAnalysisForChapters with the snapshot's
     chapterIds — landing on the subset dispatcher which joins the
     existing subset job. */

  const subsetSnapshot: AnalysisStreamSnapshot = {
    ...baseSnapshot,
    kind: 'subset',
    subsetChapterIds: [4, 7],
  };

  it('routes the subscribe POST to runAnalysisForChapters when kind === subset', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(subsetSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(runAnalysisForChaptersMock).toHaveBeenCalledTimes(1);
    expect(analyseManuscriptMock).not.toHaveBeenCalled();
    const args = runAnalysisForChaptersMock.mock.calls[0];
    expect(args[0]).toBe('m1');
    expect(args[1]).toEqual([4, 7]);
    const opts = args[2] as { signal: AbortSignal };
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('stays on the main route when kind is undefined (legacy snapshot)', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(analyseManuscriptMock).toHaveBeenCalledTimes(1);
    expect(runAnalysisForChaptersMock).not.toHaveBeenCalled();
  });

  it('dispatches phase ticks from the subset SSE onPhase callback', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(subsetSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    lastCall().onPhase?.({ phaseId: 1, progress: 0.42 });
    const snap = store.getState().analysis.activeStream;
    expect(snap?.phaseId).toBe(1);
    expect(snap?.phaseProgress).toBeCloseTo(0.42);
  });

  it('closes the subset handle on setPaused', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(subsetSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(captured[0]?.signal.aborted).toBe(false);
    store.dispatch(analysisActions.setPaused({ manuscriptId: 'm1' }));
    expect(captured[0]?.signal.aborted).toBe(true);
  });

  it('re-opens the handle when kind flips on the same manuscriptId', () => {
    /* Real-world flow: main run is alive, user clicks Retry on a
       failed chapter; the view dispatches setActiveStream with
       kind=subset on the SAME manuscriptId. The middleware must
       treat this as displacement (close the main handle, open a
       subset one on the next tick) rather than no-op. */
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(analyseManuscriptMock).toHaveBeenCalledTimes(1);
    const mainSignal = captured[0]?.signal;

    /* Shift to subset on the same manuscriptId. The SET_ACTIVE_TYPE
       handler must close the main handle; the new subset handle
       opens on its own first tick. */
    store.dispatch(analysisActions.setActiveStream(subsetSnapshot));
    expect(mainSignal?.aborted).toBe(true);
    expect(captured).toHaveLength(1);

    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(runAnalysisForChaptersMock).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(2);
    expect(captured[1]?.kind).toBe('subset');
    expect(captured[1]?.chapterIds).toEqual([4, 7]);
  });

  it('passes an empty chapterIds array through when the snapshot omits subsetChapterIds', () => {
    /* Defensive: a snapshot tagged kind=subset but missing chapterIds
       (malformed dispatch or cold-boot rehydration where the field
       was absent on disk). The middleware should pass [] through
       rather than throwing or accidentally calling the main route —
       the server will 400 the request and the middleware's error
       handler will surface the error via setHalted. */
    const store = buildStore();
    store.dispatch(
      analysisActions.setActiveStream({
        ...subsetSnapshot,
        subsetChapterIds: undefined,
      }),
    );
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(runAnalysisForChaptersMock).toHaveBeenCalledTimes(1);
    expect(runAnalysisForChaptersMock.mock.calls[0][1]).toEqual([]);
  });
});

describe('analysisStreamMiddleware — heartbeat keeps cross-view snapshot fresh (bug 6 analysis mirror)', () => {
  /* Mirror of the chapters-slice cross-book heartbeat shipped in commit
     06444ee. During quiet phases (slow ML inference between onPhase /
     onEta events) the analysis SSE only emits throttled onHeartbeat
     ticks. Pre-fix, those heartbeats were view-only — when the user
     navigated away from the analysing view the snapshot's lastTickAt
     froze and the global AnalysisPill flipped to "stalled" even though
     the run was fine. The middleware now consumes onHeartbeat and
     dispatches bumpActiveStreamHeartbeat to keep the cross-view stall
     heuristic honest. */
  it('subscribes to onHeartbeat on the analysis SSE call', () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    expect(captured[0]?.onHeartbeat).toBeInstanceOf(Function);
  });

  it('a fired heartbeat refreshes activeStream.lastTickAt', () => {
    const store = buildStore();
    /* Snapshot starts at lastTickAt: 1 (per baseSnapshot fixture). */
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 0,
        phaseProgress: 0.1,
        /* This tick itself bumps lastTickAt — but only because it carries
           lastTickAt in its payload via the middleware's onPhase wiring.
           Heartbeats arrive *between* phase ticks, when the snapshot
           would otherwise age past STALL_THRESHOLD_MS. */
      }),
    );
    /* Move the wall clock forward and fire a heartbeat. */
    const before = store.getState().analysis.activeStream?.lastTickAt ?? 0;
    const fixedNow = before + 10_000;
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      captured[0]?.onHeartbeat?.({ phaseId: 0, sample: 'chunk' });
    } finally {
      vi.restoreAllMocks();
    }
    expect(store.getState().analysis.activeStream?.lastTickAt).toBe(fixedNow);
  });

  it('heartbeat for a different manuscriptId is dropped by the cross-book guard', () => {
    /* Defensive — should never happen in practice (handle owns the
       manuscriptId), but pinning the slice-level guard so a future
       refactor that loosens the middleware doesn't silently let
       cross-tab heartbeats clobber the wrong snapshot. */
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    const initialLastTick = store.getState().analysis.activeStream?.lastTickAt;
    /* Dispatch a heartbeat directly through the slice action with a
       mismatched manuscriptId — confirms the slice's own guard fires. */
    store.dispatch(
      analysisActions.bumpActiveStreamHeartbeat({
        manuscriptId: 'm_OTHER',
        lastTickAt: 999_999,
      }),
    );
    expect(store.getState().analysis.activeStream?.lastTickAt).toBe(initialLastTick);
  });
});

/* #3967 pass 4 - the refusal of a start while the previous main run is still stopping. */
function drainingRefusal(): AnalysisError {
  const e = new AnalysisError('still stopping', 'main_analysis_running');
  e.draining = true;
  return e;
}

describe('analysisStreamMiddleware — #3435 refusal codes on a subscribe POST', () => {
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  };
  const serverSubset = {
    manuscriptId: 'm1',
    phaseId: 1,
    phaseLabel: 'Parsing and attribution',
    phaseProgress: 0.4,
    state: 'running' as const,
    engine: 'gemini' as const,
    kind: 'subset' as const,
    subsetChapterIds: [3],
    lastTickAt: 42,
    writtenAt: 43,
  };

  it('the middleware closes its handle on a refusal code without halting or toasting, re-reads getAnalysisState and restores the snapshot from it (or clears it on null); it never dispatches setPaused', async () => {
    /* Main handle refused because a subset is running: the server's subset snapshot replaces
       the stale running main one. */
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    getAnalysisStateMock.mockResolvedValueOnce(serverSubset);
    lastCall().reject(new AnalysisError('A chapter retry is running on this book.', 'subset_analysis_running'));
    await settle();
    expect(captured[0]?.signal.aborted).toBe(true);
    expect(getAnalysisStateMock).toHaveBeenCalledWith('b1');
    const snap = store.getState().analysis.activeStream;
    expect(snap).toMatchObject({ kind: 'subset', state: 'running', subsetChapterIds: [3], bookId: 'b1' });
    expect(snap?.haltCode).toBeUndefined();
    expect(store.getState().notifications.toasts).toHaveLength(0);
    expect(pauseAnalysisSpy).not.toHaveBeenCalled();

    /* Subset handle refused because a main run is live; the server has no state: cleared. */
    const store2 = buildStore();
    store2.dispatch(analysisActions.setActiveStream({ ...baseSnapshot, kind: 'subset', subsetChapterIds: [3] }));
    store2.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 1, phaseProgress: 0.1 }));
    getAnalysisStateMock.mockResolvedValueOnce(null);
    lastCall().reject(new AnalysisError('The analysis is still running on this book.', 'main_analysis_running'));
    await settle();
    expect(store2.getState().analysis.activeStream).toBeNull();
    expect(store2.getState().notifications.toasts).toHaveLength(0);
    expect(pauseAnalysisSpy).not.toHaveBeenCalled();
  });

  it('#3774 — the restored snapshot keeps the include origin the server reports (and none when it reports none)', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    getAnalysisStateMock.mockResolvedValueOnce({ ...serverSubset, subsetOrigin: 'include' as const });
    lastCall().reject(new AnalysisError('A chapter retry is running on this book.', 'subset_analysis_running'));
    await settle();
    expect(store.getState().analysis.activeStream).toMatchObject({ kind: 'subset', subsetOrigin: 'include', serverConfirmed: true });

    const store2 = buildStore();
    store2.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store2.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    getAnalysisStateMock.mockResolvedValueOnce(serverSubset);
    lastCall().reject(new AnalysisError('A chapter retry is running on this book.', 'subset_analysis_running'));
    await settle();
    expect(store2.getState().analysis.activeStream?.subsetOrigin).toBeUndefined();
  });

  it('#5156 — the restored snapshot carries the server\'s model and modelPhaseId pair (and neither when it reports none)', async () => {
    const restore = async (answer: Record<string, unknown>) => {
      const store = buildStore();
      store.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
      getAnalysisStateMock.mockResolvedValueOnce(answer);
      lastCall().reject(new AnalysisError('A chapter retry is running on this book.', 'subset_analysis_running'));
      await settle();
      return store.getState().analysis.activeStream;
    };
    const withPair = await restore({ ...serverSubset, model: 'gemma-4-26b-a4b-it', modelPhaseId: 0 });
    expect(withPair).toMatchObject({ kind: 'subset', model: 'gemma-4-26b-a4b-it', modelPhaseId: 0 });
    const without = await restore(serverSubset);
    expect(without).toMatchObject({ kind: 'subset' });
    expect(without).not.toHaveProperty('model');
    expect(without).not.toHaveProperty('modelPhaseId');
  });

  it('a chapters_restructuring refusal is quiet too: no halt, no toast, snapshot restored from the server', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    getAnalysisStateMock.mockResolvedValueOnce(null);
    lastCall().reject(
      new AnalysisError('The chapters of this book are being changed. Try again in a moment.', 'chapters_restructuring'),
    );
    await settle();
    expect(captured[0]?.signal.aborted).toBe(true);
    expect(getAnalysisStateMock).toHaveBeenCalledWith('b1');
    expect(store.getState().analysis.activeStream).toBeNull();
    expect(store.getState().notifications.toasts).toHaveLength(0);
    expect(pauseAnalysisSpy).not.toHaveBeenCalled();
  });

  it('#3436 a book_busy refusal (the book is rendering) is quiet: no halt, no toast, the stale snapshot is cleared, no run is live', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    getAnalysisStateMock.mockRejectedValueOnce(new Error('read failed'));
    lastCall().reject(new AnalysisError('This book is busy (rendering audio). Analysis is refused while it is rendering audio, so it was not started. Wait for the render to finish, then try again.', 'book_busy'));
    await settle();
    expect(captured[0]?.signal.aborted).toBe(true);
    expect(store.getState().analysis.activeStream).toBeNull();
    expect(store.getState().notifications.toasts).toHaveLength(0);
    expect(pauseAnalysisSpy).not.toHaveBeenCalled();
  });

  it('#5001 a design_in_progress refusal is not quiet: it halts with the server sentence and toasts it', async () => {
    const sentence =
      'A "Design full cast" run is in progress for this book. Wait for it to finish (or cancel it) before re-analysing.';
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    lastCall().reject(new AnalysisError(sentence, 'design_in_progress'));
    await settle();
    expect(store.getState().analysis.activeStream).toMatchObject({
      state: 'halted',
      haltCode: 'design_in_progress',
      haltReason: sentence,
    });
    expect(store.getState().notifications.toasts).toMatchObject([{ kind: 'error', message: sentence }]);
    expect(getAnalysisStateMock).not.toHaveBeenCalled();
  });

  it('a snapshot dispatched while the refusal re-read is pending is not overwritten by the server one', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    let resolveRead!: (v: unknown) => void;
    getAnalysisStateMock.mockReturnValueOnce(new Promise((r) => (resolveRead = r)));
    lastCall().reject(new AnalysisError('A chapter retry is running on this book.', 'subset_analysis_running'));
    await settle();
    expect(getAnalysisStateMock).toHaveBeenCalled();
    /* A Retry on this device starts while the re-read is in flight. */
    const newer = { ...baseSnapshot, kind: 'subset' as const, subsetChapterIds: [7], lastTickAt: 99 };
    store.dispatch(analysisActions.setActiveStream(newer));
    resolveRead({ ...serverSubset, kind: 'main', subsetChapterIds: undefined, lastTickAt: 5 });
    await settle();
    expect(store.getState().analysis.activeStream).toEqual(newer);
  });

  it('a snapshot dispatched while the book-state read is pending is not overwritten or cleared by the server one', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    getAnalysisStateMock.mockResolvedValueOnce({ ...serverSubset, kind: 'main', state: 'paused' });
    let resolveBook!: (v: unknown) => void;
    getBookStateMock.mockReturnValueOnce(new Promise((r) => (resolveBook = r)));
    lastCall().reject(drainingRefusal());
    await settle();
    expect(getBookStateMock).toHaveBeenCalledWith('b1');
    /* A Retry on this device starts while the book-state read is in flight. */
    const newer = { ...baseSnapshot, kind: 'subset' as const, subsetChapterIds: [7], lastTickAt: 99 };
    store.dispatch(analysisActions.setActiveStream(newer));
    resolveBook({ state: { castConfirmed: true } });
    await settle();
    expect(store.getState().analysis.activeStream).toEqual(newer);
  });

  it('#3967 — a book-state read that never settles is aborted at 15 s and warned; the stale running snapshot of a draining run is cleared, not kept', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = buildStore();
      store.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
      getAnalysisStateMock.mockResolvedValueOnce({ ...serverSubset, kind: 'main', state: 'paused' });
      getBookStateMock.mockReturnValueOnce(new Promise(() => {}));
      lastCall().reject(drainingRefusal());
      await vi.advanceTimersByTimeAsync(0);
      expect(bookStateSignals).toHaveLength(1);
      expect(bookStateSignals[0]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(15000);
      expect(bookStateSignals[0]!.aborted).toBe(true);
      expect(warn).toHaveBeenCalledWith('[analysis-state] refusal re-read failed:', expect.stringContaining('timed out'));
      expect(store.getState().analysis.activeStream).toBeNull();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  /* #3967 pass 3 — the first read (getAnalysisState) is bounded and clears the same way. */
  it('#3967 — a getAnalysisState read that rejects clears the stale running snapshot', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = buildStore();
      store.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
      getAnalysisStateMock.mockRejectedValueOnce(new Error('503'));
      lastCall().reject(drainingRefusal());
      await settle();
      expect(warn).toHaveBeenCalledWith('[analysis-state] refusal re-read failed:', '503');
      expect(store.getState().analysis.activeStream).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('#3967 — a getAnalysisState read that never settles is aborted at 15 s, warned, and clears the stale running snapshot', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = buildStore();
      store.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
      getAnalysisStateMock.mockReturnValueOnce(new Promise(() => {}));
      lastCall().reject(drainingRefusal());
      await vi.advanceTimersByTimeAsync(0);
      expect(analysisStateSignals).toHaveLength(1);
      expect(analysisStateSignals[0]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(15000);
      expect(analysisStateSignals[0]!.aborted).toBe(true);
      expect(warn).toHaveBeenCalledWith('[analysis-state] refusal re-read failed:', expect.stringContaining('timed out'));
      expect(store.getState().analysis.activeStream).toBeNull();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('#3967 — a snapshot dispatched while a failing getAnalysisState read is pending survives its failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = buildStore();
      store.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
      let rejectRead!: (e: unknown) => void;
      getAnalysisStateMock.mockReturnValueOnce(new Promise((_r, rej) => (rejectRead = rej)));
      lastCall().reject(drainingRefusal());
      await settle();
      const newer = { ...baseSnapshot, kind: 'subset' as const, subsetChapterIds: [7], lastTickAt: 99 };
      store.dispatch(analysisActions.setActiveStream(newer));
      rejectRead(new Error('503'));
      await settle();
      expect(store.getState().analysis.activeStream).toEqual(newer);
    } finally {
      warn.mockRestore();
    }
  });

  it('#3967 — a book-state read that rejects (not a timeout) clears the stale running snapshot, and a newer snapshot survives it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = buildStore();
      store.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
      getAnalysisStateMock.mockResolvedValueOnce({ ...serverSubset, kind: 'main', state: 'paused' });
      getBookStateMock.mockRejectedValueOnce(new Error('500'));
      lastCall().reject(drainingRefusal());
      await settle();
      expect(store.getState().analysis.activeStream).toBeNull();

      const store2 = buildStore();
      store2.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store2.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
      getAnalysisStateMock.mockResolvedValueOnce({ ...serverSubset, kind: 'main', state: 'paused' });
      let rejectBook!: (e: unknown) => void;
      getBookStateMock.mockReturnValueOnce(new Promise((_r, rej) => (rejectBook = rej)));
      lastCall().reject(drainingRefusal());
      await settle();
      const newer = { ...baseSnapshot, kind: 'subset' as const, subsetChapterIds: [7], lastTickAt: 99 };
      store2.dispatch(analysisActions.setActiveStream(newer));
      rejectBook(new Error('500'));
      await settle();
      expect(store2.getState().analysis.activeStream).toEqual(newer);
    } finally {
      warn.mockRestore();
    }
  });

  /* #3967 pass 2 — the read answering after the bound is the pass-2 repro: the server said
     `paused`, so a local `running` must not survive (the handle is closed, no tick corrects it). */
  it('#3967 — a book-state read that answers at 16 s leaves no running snapshot behind', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = buildStore();
      store.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
      getAnalysisStateMock.mockResolvedValueOnce({ ...serverSubset, kind: 'main', state: 'paused' });
      getBookStateMock.mockReturnValueOnce(
        new Promise((r) => setTimeout(() => r({ state: { castConfirmed: false } }), 16000)),
      );
      lastCall().reject(drainingRefusal());
      await vi.advanceTimersByTimeAsync(120000);
      expect(store.getState().analysis.activeStream?.state).not.toBe('running');
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('a non-running server snapshot for a confirmed book is not restored (the cold-boot gate)', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    getAnalysisStateMock.mockResolvedValueOnce({ ...serverSubset, kind: 'main', state: 'paused' });
    getBookStateMock.mockResolvedValueOnce({ state: { castConfirmed: true } });
    lastCall().reject(drainingRefusal());
    await settle();
    expect(store.getState().analysis.activeStream).toBeNull();
    expect(pauseAnalysisSpy).not.toHaveBeenCalled();
  });
});

describe('analysisStreamMiddleware — #3435 a subset handle ending in a not-a-failure code', () => {
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  };
  const subsetSnapshot: AnalysisStreamSnapshot = { ...baseSnapshot, kind: 'subset', subsetChapterIds: [3] };

  it('a subset cast_incomplete halts the snapshot with its message and raises no toast (needs-action, not a failure)', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(subsetSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    lastCall().reject(new AnalysisError('Phase 0 paused - 1 chapter still needs cast detection.', 'cast_incomplete'));
    await settle();
    expect(store.getState().analysis.activeStream).toMatchObject({
      state: 'halted',
      haltCode: 'cast_incomplete',
      haltReason: 'Phase 0 paused - 1 chapter still needs cast detection.',
    });
    expect(store.getState().notifications.toasts).toHaveLength(0);
  });

  it('a subset resume_required halts the snapshot with its message and raises no toast', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(subsetSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 1, phaseProgress: 0.5 }));
    const message =
      'Chapter Two re-analysed. Chapter Three still needs attribution — resume the analysis to finish the book.';
    lastCall().reject(new AnalysisError(message, 'resume_required'));
    await settle();
    expect(store.getState().analysis.activeStream).toMatchObject({
      state: 'halted',
      haltCode: 'resume_required',
      haltReason: message,
    });
    expect(store.getState().notifications.toasts).toHaveLength(0);
  });

  it('control: a subset handle ending in a real failure code still toasts', async () => {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(subsetSnapshot));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    lastCall().reject(new AnalysisError('The analyzer timed out.', 'analyzer-timeout'));
    await settle();
    expect(store.getState().analysis.activeStream).toMatchObject({ state: 'halted', haltCode: 'analyzer-timeout' });
    expect(store.getState().notifications.toasts).toHaveLength(1);
  });
});

/* #3967 pass 4 - a failed or hung state read clears the snapshot only when the refusal does
   not say a run is live. A live run's snapshot is the one thing that keeps Retry disabled and
   the layout's background emotion run off the book; clearing it would lose both. */
describe('analysisStreamMiddleware - #3967 the refusal re-read failing keeps a live run snapshot', () => {
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  };
  const facts = (store: ReturnType<typeof buildStore>) => {
    const a = store.getState().analysis.activeStream;
    return {
      snapshot: a ? `${a.kind ?? 'main'}:${a.state}` : null,
      runningForBook: selectAnalysisRunningForBook(store.getState() as never, 'b1'),
      foregroundWork: selectBookHasForegroundWork(store.getState() as never, 'b1'),
    };
  };
  function seeded(snap: AnalysisStreamSnapshot = baseSnapshot) {
    const store = buildStore();
    store.dispatch(analysisActions.setActiveStream(snap));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    return store;
  }

  it('P4-M1 subset_analysis_running, state read rejects: the snapshot stays running', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = seeded();
      getAnalysisStateMock.mockRejectedValueOnce(new Error('503'));
      lastCall().reject(new AnalysisError('A chapter retry is running on this book.', 'subset_analysis_running'));
      await settle();
      expect(facts(store)).toEqual({ snapshot: 'main:running', runningForBook: true, foregroundWork: true });
    } finally {
      warn.mockRestore();
    }
  });

  it('P4-M2 main_analysis_running (not draining), state read never settles: the snapshot stays running', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = seeded({ ...baseSnapshot, kind: 'subset', subsetChapterIds: [3] });
      getAnalysisStateMock.mockReturnValueOnce(new Promise(() => {}));
      lastCall().reject(new AnalysisError('still running', 'main_analysis_running'));
      await vi.advanceTimersByTimeAsync(16_000);
      expect(facts(store)).toEqual({ snapshot: 'subset:running', runningForBook: true, foregroundWork: true });
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('a book-state read that fails after a live-run refusal keeps the snapshot too (the server said a run is live)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = seeded();
      getAnalysisStateMock.mockResolvedValueOnce({ manuscriptId: 'm1', phaseId: 1, phaseLabel: 'p', phaseProgress: 0.4, state: 'paused', engine: 'gemini', kind: 'main', lastTickAt: 42, writtenAt: 43 });
      getBookStateMock.mockRejectedValueOnce(new Error('503'));
      lastCall().reject(new AnalysisError('A chapter retry is running on this book.', 'subset_analysis_running'));
      await settle();
      expect(store.getState().analysis.activeStream?.state).toBe('running');
    } finally {
      warn.mockRestore();
    }
  });

  it('chapters_restructuring, state read rejects: no run is live, so the stale snapshot is cleared', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = seeded();
      getAnalysisStateMock.mockRejectedValueOnce(new Error('503'));
      lastCall().reject(new AnalysisError('The chapters of this book are being changed.', 'chapters_restructuring'));
      await settle();
      expect(facts(store)).toEqual({ snapshot: null, runningForBook: false, foregroundWork: false });
    } finally {
      warn.mockRestore();
    }
  });

  it('a draining main run, state read rejects: the snapshot is cleared', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = seeded();
      getAnalysisStateMock.mockRejectedValueOnce(new Error('503'));
      lastCall().reject(drainingRefusal());
      await settle();
      expect(store.getState().analysis.activeStream).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('the clear is local: it is not the broadcast analysis/clearActiveStream action, so it cannot wipe the owning tab pill', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const types: string[] = [];
      const store = configureStore({
        reducer: { analysis: analysisSlice.reducer, notifications: notificationsSlice.reducer },
        middleware: (getDefault) =>
          getDefault().concat(analysisStreamMiddleware, (() => (next: (a: unknown) => unknown) => (action: unknown) => {
            types.push((action as { type: string }).type);
            return next(action);
          }) as Middleware),
      });
      store.dispatch(analysisActions.setActiveStream(baseSnapshot));
      store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
      getAnalysisStateMock.mockRejectedValueOnce(new Error('503'));
      lastCall().reject(drainingRefusal());
      await settle();
      expect(store.getState().analysis.activeStream).toBeNull();
      expect(types).not.toContain('analysis/clearActiveStream');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('analysisStreamMiddleware — liveness query (plan 291, R30)', () => {
  it('answers true only while its handle is open for the manuscript the book snapshot names', async () => {
    const { isAnalysisStreamLive } = await import('./analysis-slice');
    const store = buildStore();
    const live = (bookId: string) => store.dispatch(isAnalysisStreamLive(bookId)) as unknown;
    expect(live('b1')).toBe(false);
    store.dispatch(analysisActions.setActiveStream(baseSnapshot));
    /* No handle before the first tick. */
    expect(live('b1')).toBe(false);
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseProgress: 0.1 }));
    expect(live('b1')).toBe(true);
    expect(live('b2')).toBe(false);
    store.dispatch(analysisActions.setHalted({ manuscriptId: 'm1', code: 'aborted', message: 'x' }));
    expect(live('b1')).toBe(false);
  });
});

describe('analysisStreamMiddleware — live roster frames (#5270)', () => {
  const row = (id: string, extra: Partial<Character> = {}): Character => ({
    id,
    name: id.toUpperCase(),
    role: 'character',
    color: 'slate',
    ...extra,
  });
  const seeded = [row('a', { voiceId: 'v-a' }), row('b'), row('c')];
  const frame = [row('a', { lines: 7 }), row('b', { name: 'B prime' })];

  function buildRosterStore(loadedManuscriptId = 'm1') {
    const recorded: Array<{ type: string; meta?: unknown }> = [];
    const recorder: Middleware = () => (next) => (action) => {
      recorded.push(action as { type: string; meta?: unknown });
      return next(action);
    };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        notifications: notificationsSlice.reducer,
        cast: castSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        /* The stage names another book, so a bookId read off it would show. */
        ui: (s: { stage: { kind: string; bookId: string } } = { stage: { kind: 'ready', bookId: 'b-stage' } }) => s,
      },
      preloadedState: { loadedBook: { loadedBookId: 'b1', loadedManuscriptId } },
      middleware: (getDefault) => getDefault().concat(analysisStreamMiddleware, recorder),
    });
    store.dispatch(castActions.setCharacters(seeded));
    recorded.length = 0;
    return { store, recorded };
  }

  type RosterStore = ReturnType<typeof buildRosterStore>['store'];

  function openStream(store: RosterStore, snap: AnalysisStreamSnapshot = baseSnapshot) {
    store.dispatch(analysisActions.setActiveStream(snap));
    store.dispatch(
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: snap.manuscriptId,
        phaseId: 0,
        phaseProgress: 0.1,
      }),
    );
    return lastCall();
  }

  const subsetSnapshot: AnalysisStreamSnapshot = {
    ...baseSnapshot,
    kind: 'subset',
    subsetChapterIds: [2],
  };

  const expectFrameApplied = (store: RosterStore) => {
    const characters = store.getState().cast.characters;
    expect(characters.map((c) => c.id)).toEqual(['a', 'b']);
    expect(characters[0]).toMatchObject({ id: 'a', voiceId: 'v-a', lines: 7 });
    expect(characters[1]).toMatchObject({ id: 'b', name: 'B prime' });
  };

  it('(a) a main-run frame replaces the roster and keeps a surviving voice', () => {
    const { store } = buildRosterStore();
    const call = openStream(store);
    expect(call.kind).toBe('main');
    call.onCastUpdate?.({ characters: frame });
    expectFrameApplied(store);
  });

  it('(b) the analysing view’s chapter Retry (no subsetOrigin) replaces the roster the same way', () => {
    const { store } = buildRosterStore();
    const call = openStream(store, subsetSnapshot);
    expect(call.kind).toBe('subset');
    call.onCastUpdate?.({ characters: frame });
    expectFrameApplied(store);
  });

  it.each(['include', 'reanalyse'] as const)(
    '(b2) a Generate-view %s run delta-merges the frame, so a row only in cast.json survives',
    (subsetOrigin) => {
      const { store, recorded } = buildRosterStore();
      const call = openStream(store, { ...subsetSnapshot, subsetOrigin });
      expect(call.kind).toBe('subset');
      recorded.length = 0;
      call.onCastUpdate?.({ characters: frame });
      expect(recorded.map((a) => a.type)).toEqual(['cast/mergeCharacters']);
      expect(recorded[0]?.meta).toEqual({ fromAnalysis: true, bookId: 'b1' });
      const characters = store.getState().cast.characters;
      /* `c` is in the confirmed cast but not in the name-only preview frame. */
      expect(characters.map((c) => c.id)).toEqual(['a', 'b', 'c']);
      expect(characters[0]).toMatchObject({ id: 'a', voiceId: 'v-a', lines: 7 });
      expect(characters[1]).toMatchObject({ id: 'b', name: 'B prime' });
    },
  );

  it('(c) dispatches cast/replaceLiveRoster naming the snapshot’s book', () => {
    const { store, recorded } = buildRosterStore();
    const call = openStream(store);
    recorded.length = 0;
    call.onCastUpdate?.({ characters: frame });
    expect(recorded.map((a) => a.type)).toEqual(['cast/replaceLiveRoster']);
    expect(recorded[0]?.meta).toEqual({ bookId: 'b1' });
  });

  it('(d) skips a frame when the cast slice holds another book', () => {
    const { store, recorded } = buildRosterStore('other');
    const call = openStream(store);
    recorded.length = 0;
    const before = store.getState().cast.characters;
    call.onCastUpdate?.({ characters: frame });
    expect(recorded).toEqual([]);
    expect(store.getState().cast.characters).toBe(before);
  });

  it.each([
    ['clearActiveStream', () => analysisActions.clearActiveStream()],
    ['setHalted', () => analysisActions.setHalted({ manuscriptId: 'm1', code: 'unknown', message: 'x' })],
    ['setPaused', () => analysisActions.setPaused({ manuscriptId: 'm1' })],
  ])('(e) drops a frame from the old handle after %s', (_label, end) => {
    const { store, recorded } = buildRosterStore();
    const call = openStream(store);
    store.dispatch(end());
    recorded.length = 0;
    const before = store.getState().cast.characters;
    call.onCastUpdate?.({ characters: frame });
    expect(recorded).toEqual([]);
    expect(store.getState().cast.characters).toBe(before);
  });

  it('(e) after a displacement the old handle’s frame is dropped and the new one applies', () => {
    /* The slices hold m2, so only the handle guard can drop the old frame ... */
    const { store, recorded } = buildRosterStore('m1');
    const old = openStream(store);
    const next = openStream(store, { ...baseSnapshot, manuscriptId: 'm2', bookId: 'b2' });
    expect(next).not.toBe(old);
    recorded.length = 0;
    const before = store.getState().cast.characters;
    old.onCastUpdate?.({ characters: frame });
    expect(recorded).toEqual([]);
    expect(store.getState().cast.characters).toBe(before);
    /* ... and the new handle applies once the slices hold its book. */
    store.dispatch({ type: manuscriptActions.uploadComplete.type, payload: { manuscriptId: 'm2' } });
    recorded.length = 0;
    next.onCastUpdate?.({ characters: frame });
    expect(recorded.map((a) => a.type)).toEqual(['cast/replaceLiveRoster']);
    expect(recorded[0]?.meta).toEqual({ bookId: 'b2' });
    expectFrameApplied(store);
  });

  it('(f) a double delivery is idempotent and the latest frame wins', () => {
    const { store } = buildRosterStore();
    const call = openStream(store);
    call.onCastUpdate?.({ characters: frame });
    const once = store.getState().cast.characters;
    call.onCastUpdate?.({ characters: frame });
    expect(store.getState().cast.characters).toEqual(once);

    const frame2 = [row('a', { lines: 9 }), row('d')];
    call.onCastUpdate?.({ characters: frame2 });
    call.onCastUpdate?.({ characters: frame });
    call.onCastUpdate?.({ characters: frame2 });
    const characters = store.getState().cast.characters;
    expect(characters.map((c) => c.id)).toEqual(['a', 'd']);
    expect(characters[0]).toMatchObject({ voiceId: 'v-a', lines: 9 });
  });
});
