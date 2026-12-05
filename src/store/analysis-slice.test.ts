/* Pairs with docs/features/archive/32-sticky-analysis.md.

   The analysis slice is intentionally narrow: an out-of-band snapshot for
   the (future B3) AnalysisPill, plus a paused/halted flag that the
   analysis-stream middleware (this file's sibling) translates into a
   server-side /analysis/pause POST. Tests cover the reducer surface,
   cross-book guard, and idempotency of the terminal transitions. */

import { describe, it, expect } from 'vitest';
import {
  analysisSlice,
  analysisActions,
  isStaleIncludeSnapshot,
  UNCONFIRMED_INCLUDE_MAX_MS,
  type AnalysisStreamSnapshot,
} from './analysis-slice';
import { STALL_THRESHOLD_MS } from './chapters-slice';
import { ANALYSIS_STREAM_FAILED } from '../lib/analysis-stream-codes';
import { analyzerSharesGenerationDevice } from '../lib/analyzer-endpoints';

const baseSnapshot: AnalysisStreamSnapshot = {
  bookId: 'b1',
  manuscriptId: 'm1',
  bookTitle: 'the Coalfall Commission',
  phaseId: 0,
  phaseLabel: 'Detecting characters',
  phaseProgress: 0,
  remainingMs: null,
  lastTickAt: 1000,
  state: 'running',
};

describe('analysisSlice — activeStream snapshot reducers', () => {
  it('starts with activeStream: null', () => {
    const state = analysisSlice.reducer(undefined, { type: 'noop' });
    expect(state.activeStream).toBeNull();
  });

  it('setActiveStream sets the snapshot verbatim', () => {
    const state = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    expect(state.activeStream).toEqual(baseSnapshot);
  });

  it('the in-run reducers (tick, heartbeat, paused, halted) keep the origin of a subset run, so a run that is progressing or ending is still told apart as an include (#3774)', () => {
    const snap = { ...baseSnapshot, kind: 'subset' as const, subsetChapterIds: [3], subsetOrigin: 'include' as const };
    let state = analysisSlice.reducer(undefined, analysisActions.setActiveStream(snap));
    state = analysisSlice.reducer(
      state,
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: snap.manuscriptId, phaseId: 1, phaseProgress: 0.5, lastTickAt: 99 }),
    );
    state = analysisSlice.reducer(state, analysisActions.bumpActiveStreamHeartbeat({ manuscriptId: snap.manuscriptId, lastTickAt: 100 }));
    expect(state.activeStream).toMatchObject({ phaseId: 1, lastTickAt: 100, subsetOrigin: 'include' });
    expect(
      analysisSlice.reducer(state, analysisActions.setPaused({ manuscriptId: snap.manuscriptId })).activeStream,
    ).toMatchObject({ state: 'paused', subsetOrigin: 'include' });
    expect(
      analysisSlice.reducer(state, analysisActions.setHalted({ manuscriptId: snap.manuscriptId, code: 'x', message: 'm' })).activeStream,
    ).toMatchObject({ state: 'halted', subsetOrigin: 'include' });
  });

  it('serverConfirmed: set by a tick, a heartbeat or the busy mark (this book only), kept through pause/halt, and gates isStaleIncludeSnapshot (#3774)', () => {
    const snap = { ...baseSnapshot, kind: 'subset' as const, subsetChapterIds: [3], subsetOrigin: 'include' as const };
    const seeded = analysisSlice.reducer(undefined, analysisActions.setActiveStream(snap));
    const quiet = snap.lastTickAt + STALL_THRESHOLD_MS + 1;
    expect(seeded.activeStream?.serverConfirmed).toBeUndefined();
    expect(isStaleIncludeSnapshot(seeded.activeStream, 'b1', quiet)).toBe(false);
    const tick = analysisSlice.reducer(
      seeded,
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 1 }),
    );
    const beat = analysisSlice.reducer(seeded, analysisActions.bumpActiveStreamHeartbeat({ manuscriptId: 'm1', lastTickAt: 1000 }));
    const mark = analysisSlice.reducer(seeded, analysisActions.markAnalysisServerConfirmed({ bookId: 'b1' }));
    for (const s of [tick, beat, mark]) {
      expect(s.activeStream?.serverConfirmed).toBe(true);
      expect(isStaleIncludeSnapshot(s.activeStream, 'b1', quiet)).toBe(true);
      expect(analysisSlice.reducer(s, analysisActions.setPaused({ manuscriptId: 'm1' })).activeStream?.serverConfirmed).toBe(true);
    }
    expect(
      analysisSlice.reducer(seeded, analysisActions.markAnalysisServerConfirmed({ bookId: 'other' })).activeStream?.serverConfirmed,
    ).toBeUndefined();
  });

  it('an UNCONFIRMED include snapshot is stale only once it is older than UNCONFIRMED_INCLUDE_MAX_MS; a confirmed one keeps the 30 s rule (#3774)', () => {
    const snap = { ...baseSnapshot, kind: 'subset' as const, subsetChapterIds: [3], subsetOrigin: 'include' as const };
    expect(UNCONFIRMED_INCLUDE_MAX_MS).toBe(120_000);
    expect(isStaleIncludeSnapshot(snap, 'b1', snap.lastTickAt + UNCONFIRMED_INCLUDE_MAX_MS)).toBe(false);
    expect(isStaleIncludeSnapshot(snap, 'b1', snap.lastTickAt + UNCONFIRMED_INCLUDE_MAX_MS + 1)).toBe(true);
    const confirmed = { ...snap, serverConfirmed: true };
    expect(isStaleIncludeSnapshot(confirmed, 'b1', snap.lastTickAt + STALL_THRESHOLD_MS)).toBe(false);
    expect(isStaleIncludeSnapshot(confirmed, 'b1', snap.lastTickAt + STALL_THRESHOLD_MS + 1)).toBe(true);
    expect(isStaleIncludeSnapshot({ ...snap, state: 'paused' }, 'b1', snap.lastTickAt + UNCONFIRMED_INCLUDE_MAX_MS + 1)).toBe(false);
    expect(isStaleIncludeSnapshot(snap, 'other', snap.lastTickAt + UNCONFIRMED_INCLUDE_MAX_MS + 1)).toBe(false);
  });

  it('clearActiveStream tears down the snapshot', () => {
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(s1, analysisActions.clearActiveStream());
    expect(s2.activeStream).toBeNull();
  });

  it('applyAnalysisSnapshotTick updates phase + progress + lastTickAt', () => {
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 1,
        phaseLabel: 'Parsing and attribution',
        phaseProgress: 0.42,
        lastTickAt: 2500,
      }),
    );
    expect(s2.activeStream).toMatchObject({
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.42,
      lastTickAt: 2500,
    });
    /* Unchanged fields preserved. */
    expect(s2.activeStream?.bookId).toBe('b1');
    expect(s2.activeStream?.state).toBe('running');
  });

  it('applyAnalysisSnapshotTick captures the server model id and preserves it across ticks that omit it', () => {
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', model: 'qwen3.5:9b' }),
    );
    expect(s2.activeStream?.model).toBe('qwen3.5:9b');
    /* A later eta-only tick (no model field) must NOT wipe the captured model. */
    const s3 = analysisSlice.reducer(
      s2,
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', remainingMs: 5000 }),
    );
    expect(s3.activeStream?.model).toBe('qwen3.5:9b');
  });

  it('applyAnalysisSnapshotTick records the phase a model was reported for, and only a tick with a model moves the pair (#5156)', () => {
    const tick = (state: ReturnType<typeof analysisSlice.reducer>, over: { phaseId?: number; model?: string }) =>
      analysisSlice.reducer(state, analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', ...over }));
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = tick(s1, { phaseId: 1, model: 'm1' });
    expect(s2.activeStream).toMatchObject({ model: 'm1', modelPhaseId: 1 });
    const s3 = tick(s2, { phaseId: 0 });
    expect(s3.activeStream).toMatchObject({ phaseId: 0, model: 'm1', modelPhaseId: 1 });
    const s4 = tick(s3, { model: 'm2' });
    expect(s4.activeStream?.model).toBe('m2');
    expect(s4.activeStream?.modelPhaseId).toBeUndefined();
  });

  it('applyAnalysisSnapshotTick only updates fields supplied — undefined leaves prior values intact', () => {
    const s1 = analysisSlice.reducer(
      undefined,
      analysisActions.setActiveStream({
        ...baseSnapshot,
        phaseId: 1,
        phaseProgress: 0.5,
        remainingMs: 30_000,
      }),
    );
    /* eta-only tick. */
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        remainingMs: 12_000,
        lastTickAt: 3000,
      }),
    );
    expect(s2.activeStream?.remainingMs).toBe(12_000);
    expect(s2.activeStream?.phaseId).toBe(1); // preserved
    expect(s2.activeStream?.phaseProgress).toBe(0.5); // preserved
    expect(s2.activeStream?.lastTickAt).toBe(3000); // updated
  });

  it('tracks phaseElapsedMs and resets it when the phase advances (subset pill mapping)', () => {
    const s1 = analysisSlice.reducer(
      undefined,
      analysisActions.setActiveStream({ ...baseSnapshot, phaseId: 0, phaseElapsedMs: 0 }),
    );
    /* Heartbeat within phase 0 accumulates elapsed. */
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, phaseElapsedMs: 8000 }),
    );
    expect(s2.activeStream?.phaseElapsedMs).toBe(8000);
    /* Phase advances to 1 → elapsed resets even though this tick omits it. */
    const s3 = analysisSlice.reducer(
      s2,
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 1, phaseProgress: 0.02 }),
    );
    expect(s3.activeStream?.phaseElapsedMs).toBe(0);
    /* Heartbeats within phase 1 accumulate again. */
    const s4 = analysisSlice.reducer(
      s3,
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 1, phaseElapsedMs: 3000 }),
    );
    expect(s4.activeStream?.phaseElapsedMs).toBe(3000);
  });

  it('cross-book guard: applyAnalysisSnapshotTick for a different manuscriptId is a no-op', () => {
    /* Multi-tab safety. The pill snapshot is global per browser; another
       tab analysing a different book must not clobber this tab's
       snapshot just because both are dispatching ticks. */
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm_OTHER',
        phaseId: 2,
        phaseProgress: 0.99,
      }),
    );
    expect(s2.activeStream).toEqual(baseSnapshot);
  });

  it('applyAnalysisSnapshotTick is a no-op when activeStream is null (no snapshot to update)', () => {
    const s1 = analysisSlice.reducer(
      undefined,
      analysisActions.applyAnalysisSnapshotTick({
        manuscriptId: 'm1',
        phaseId: 1,
      }),
    );
    expect(s1.activeStream).toBeNull();
  });

  /* Heartbeat-only refresh — mirror of the chapters-slice
     updateActiveStreamProgress lastTickAt-only bump from commit 06444ee.
     Keeps the AnalysisPill's stall heuristic honest during quiet phases
     when no onPhase / onEta ticks are arriving and the user is on a
     different view. */
  it('bumpActiveStreamHeartbeat refreshes only lastTickAt; everything else preserved', () => {
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.bumpActiveStreamHeartbeat({ manuscriptId: 'm1', lastTickAt: 9999 }),
    );
    expect(s2.activeStream?.lastTickAt).toBe(9999);
    /* All other fields untouched. */
    expect(s2.activeStream).toMatchObject({
      ...baseSnapshot,
      lastTickAt: 9999,
    });
  });

  it('cross-book guard: bumpActiveStreamHeartbeat for a different manuscriptId is a no-op', () => {
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.bumpActiveStreamHeartbeat({ manuscriptId: 'm_OTHER', lastTickAt: 9999 }),
    );
    expect(s2.activeStream).toEqual(baseSnapshot);
  });

  it('bumpActiveStreamHeartbeat is a no-op when activeStream is null', () => {
    const s1 = analysisSlice.reducer(
      undefined,
      analysisActions.bumpActiveStreamHeartbeat({ manuscriptId: 'm1', lastTickAt: 1234 }),
    );
    expect(s1.activeStream).toBeNull();
  });

  it('setHalted flips state + carries the code + message; cross-book guarded', () => {
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.setHalted({
        manuscriptId: 'm1',
        code: 'attribution_drift',
        message: 'Phase 1 demoted 60% of sentences.',
      }),
    );
    expect(s2.activeStream).toMatchObject({
      state: 'halted',
      haltCode: 'attribution_drift',
      haltReason: 'Phase 1 demoted 60% of sentences.',
    });
    /* Wrong-manuscript halt does not touch the snapshot. */
    const s3 = analysisSlice.reducer(
      s2,
      analysisActions.setHalted({
        manuscriptId: 'm_OTHER',
        code: 'unknown',
        message: 'other tab',
      }),
    );
    expect(s3.activeStream).toEqual(s2.activeStream);
  });

  /* #3084 F7 — a halted run carries the classifier's structured "how to
     fix" list on the SAME snapshot record (never a separate one); this is
     what lets the analysing view render it for a user who navigated away
     and back within the session. Mutation: delete
     `snap.haltFixes = action.payload.fixes;` from the reducer → the first
     assertion below reddens. */
  it('setHalted stores fixes as haltFixes; a fixless halt leaves it undefined (#3084 F7)', () => {
    const fixes = [
      { label: 'Raise Ollama num_ctx (the binding limit)', settingKey: 'analyzer.ollama.numCtx' },
      {
        label: 'Read: When a model thinks past its output limit',
        wikiPage: 'Analysis-and-the-Analyzer',
      },
    ];
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.setHalted({
        manuscriptId: 'm1',
        code: 'analyzer-reasoning-overflow',
        message: 'The model spent its output budget on reasoning.',
        fixes,
      }),
    );
    expect(s2.activeStream?.haltFixes).toEqual(fixes);
    /* Same record, same pre-2b fields. */
    expect(s2.activeStream).toMatchObject({
      state: 'halted',
      haltCode: 'analyzer-reasoning-overflow',
      haltReason: 'The model spent its output budget on reasoning.',
    });
    /* Every other halt code omits `fixes` — the field must stay undefined
       rather than inherit anything. */
    const s3 = analysisSlice.reducer(
      s1,
      analysisActions.setHalted({
        manuscriptId: 'm1',
        code: 'attribution_drift',
        message: 'Phase 1 demoted 60% of sentences.',
      }),
    );
    expect(s3.activeStream?.haltFixes).toBeUndefined();
  });

  it('setPaused flips state to paused; cross-book guarded', () => {
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(s1, analysisActions.setPaused({ manuscriptId: 'm1' }));
    expect(s2.activeStream?.state).toBe('paused');
    const s3 = analysisSlice.reducer(s2, analysisActions.setPaused({ manuscriptId: 'm_OTHER' }));
    expect(s3.activeStream?.state).toBe('paused'); // still paused, m_OTHER ignored
  });

  it('setSeriesPrior populates the snapshot field with count + names; cross-book guarded', () => {
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.setSeriesPrior({
        manuscriptId: 'm1',
        count: 41,
        names: ['Wren', 'Marlow', 'Oduvan'],
      }),
    );
    expect(s2.activeStream?.seriesPrior).toEqual({
      count: 41,
      names: ['Wren', 'Marlow', 'Oduvan'],
    });
    /* Cross-book: another tab's series-prior event must not poison this tab. */
    const s3 = analysisSlice.reducer(
      s2,
      analysisActions.setSeriesPrior({
        manuscriptId: 'm_OTHER',
        count: 99,
        names: ['Wrong'],
      }),
    );
    expect(s3.activeStream?.seriesPrior?.count).toBe(41);
  });

  it('setSeriesPrior is a no-op when activeStream is null', () => {
    /* The server emits the event only after the slice's activeStream
       is set (the view dispatches setActiveStream before opening the
       SSE), so this case is defensive — a malformed action that lands
       early must not throw. */
    const s1 = analysisSlice.reducer(
      undefined,
      analysisActions.setSeriesPrior({
        manuscriptId: 'm1',
        count: 5,
        names: ['x', 'y'],
      }),
    );
    expect(s1.activeStream).toBeNull();
  });

  it('hydrateColdBoot writes the snapshot when activeStream is currently null', () => {
    const state = analysisSlice.reducer(
      undefined,
      analysisActions.hydrateColdBoot({ ...baseSnapshot, state: 'paused' }),
    );
    expect(state.activeStream).toMatchObject({
      bookId: 'b1',
      manuscriptId: 'm1',
      state: 'paused',
    });
  });

  it('hydrateColdBoot is a no-op when activeStream is already set (live SSE wins)', () => {
    /* The cold-boot fetch can resolve AFTER the analysing view has
       mounted and dispatched its own setActiveStream. The live snapshot
       always wins — overwriting it with a stale disk snapshot would
       reset progress / engine / kind to the on-disk values, causing
       a visible flicker and (worse) misreporting the live engine to
       the reverse-direction local-analyzer guard. */
    const live: AnalysisStreamSnapshot = {
      ...baseSnapshot,
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.42,
      state: 'running',
    };
    const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(live));
    const s2 = analysisSlice.reducer(
      s1,
      analysisActions.hydrateColdBoot({
        ...baseSnapshot,
        bookId: 'b_OTHER',
        manuscriptId: 'm_OTHER',
        phaseId: 0,
        phaseLabel: 'Detecting characters',
        phaseProgress: 0,
        state: 'paused',
      }),
    );
    expect(s2.activeStream).toEqual(live);
  });

  /* Cross-tab BroadcastChannel hydrate (plan 63). The middleware
     translates inbound channel messages into this reducer; tests for
     the middleware live in `broadcast-middleware.test.ts`. Here we
     pin the reducer's contract: it replaces activeStream verbatim,
     including null (sibling tab cleared the stream). */
  describe('applyExternalAnalysisSnapshot — cross-tab inbound', () => {
    it('replaces activeStream verbatim with the inbound snapshot', () => {
      const sibling: AnalysisStreamSnapshot = {
        ...baseSnapshot,
        bookId: 'b_SIBLING',
        manuscriptId: 'm_SIBLING',
        phaseProgress: 0.8,
      };
      const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
      const s2 = analysisSlice.reducer(
        s1,
        analysisActions.applyExternalAnalysisSnapshot(sibling),
      );
      expect(s2.activeStream).toEqual(sibling);
    });

    it('accepts null to mirror a sibling clearActiveStream', () => {
      const s1 = analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot));
      const s2 = analysisSlice.reducer(s1, analysisActions.applyExternalAnalysisSnapshot(null));
      expect(s2.activeStream).toBeNull();
    });
  });

  /* #3198 — a tick is proof of life. The stream middleware halts the
     snapshot with `stream_failed` when ITS socket dies; if the view's own
     socket is still delivering ticks, the run is alive and the halt was
     about the wrong thing. Only that one code is lifted: analyzer-level
     halts are a verdict on the run (no tick can follow them anyway), and
     paused must survive a late buffered tick. */
  describe('applyAnalysisSnapshotTick — lifts a connection-level halt', () => {
    const halted = (code: string) =>
      analysisSlice.reducer(
        analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot)),
        analysisActions.setHalted({ manuscriptId: 'm1', code, message: 'socket died' }),
      );
    const tick = analysisActions.applyAnalysisSnapshotTick({
      manuscriptId: 'm1',
      phaseId: 1,
      phaseProgress: 0.4,
      lastTickAt: 2000,
    });

    it('a same-manuscript tick flips a stream_failed halt back to running and drops the stale reason', () => {
      /* Mutation: delete the heal block → state stays 'halted' → red. */
      const s = analysisSlice.reducer(halted(ANALYSIS_STREAM_FAILED), tick);
      expect(s.activeStream).toMatchObject({ state: 'running', phaseId: 1, phaseProgress: 0.4 });
      expect(s.activeStream?.haltCode).toBeUndefined();
      expect(s.activeStream?.haltReason).toBeUndefined();
    });

    it('a tick for a DIFFERENT manuscript does not lift it (cross-book guard runs first)', () => {
      const s = analysisSlice.reducer(
        halted(ANALYSIS_STREAM_FAILED),
        analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm_OTHER', phaseId: 1, phaseProgress: 0.4 }),
      );
      expect(s.activeStream?.state).toBe('halted');
      expect(s.activeStream?.haltCode).toBe(ANALYSIS_STREAM_FAILED);
    });

    it.each(['attribution_drift', 'cast_incomplete', 'stage1_shrink_refused', 'unknown'])(
      'an analyzer-level halt (%s) is NOT lifted by a tick',
      (code) => {
        /* Mutation: drop the `haltCode === ANALYSIS_STREAM_FAILED` term → red. */
        const s = analysisSlice.reducer(halted(code), tick);
        expect(s.activeStream?.state).toBe('halted');
        expect(s.activeStream?.haltCode).toBe(code);
        expect(s.activeStream?.haltReason).toBe('socket died');
      },
    );

    it('a paused snapshot stays paused through a late tick', () => {
      const paused = analysisSlice.reducer(
        analysisSlice.reducer(undefined, analysisActions.setActiveStream(baseSnapshot)),
        analysisActions.setPaused({ manuscriptId: 'm1' }),
      );
      const s = analysisSlice.reducer(paused, tick);
      expect(s.activeStream?.state).toBe('paused');
    });
  });
});

describe('selectMainAnalysisLive (#3435 decision A)', () => {
  it.each([
    ['no snapshot', null, false],
    ['another manuscript', { ...baseSnapshot, manuscriptId: 'm2' }, false],
    ['a subset run', { ...baseSnapshot, kind: 'subset' as const, subsetChapterIds: [3] }, false],
    ['a paused main run', { ...baseSnapshot, state: 'paused' as const }, false],
    ['a halted main run', { ...baseSnapshot, state: 'halted' as const }, false],
    ['a running main run (kind main)', { ...baseSnapshot, kind: 'main' as const }, true],
    ['a running main run (legacy, no kind)', baseSnapshot, true],
  ])('%s', async (_label, activeStream, expected) => {
    const { selectMainAnalysisLive } = await import('./analysis-slice');
    const state = { analysis: { ...analysisSlice.getInitialState(), activeStream } };
    expect(selectMainAnalysisLive(state, 'm1')).toBe(expected);
  });
});

/* #3084 wave 3d review pass 4 (J) — a fallback switch moves the card the run holds; the live snapshot
   follows it (the reverse guard and the generation hold read engine/gpu from it). */
describe('applyAnalysisSnapshotTick — the run engine/card after a fallback switch (#3084 wave 3d review pass 4, J)', () => {
  const start = (extra: Partial<AnalysisStreamSnapshot>) =>
    analysisSlice.reducer(undefined, analysisActions.setActiveStream({ ...baseSnapshot, ...extra }));

  it('adopts the server run engine; a run that now holds Ollama carries no endpoint card', () => {
    const s = analysisSlice.reducer(
      start({ engine: 'openai', gpu: 'none' }),
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', engine: 'local', lastTickAt: 5000 }),
    );
    expect(s.activeStream).toMatchObject({ engine: 'local', gpu: undefined });
  });

  it('a switch from an off-card endpoint to an endpoint on a card takes that card', () => {
    const s = analysisSlice.reducer(
      start({ engine: 'openai', gpu: 'none' }),
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', engine: 'openai', gpu: 'cuda:0' }),
    );
    expect(s.activeStream).toMatchObject({ engine: 'openai', gpu: 'cuda:0' });
  });

  it('two different cards held by the run read as any (the rule the start snapshot uses)', () => {
    const s = analysisSlice.reducer(
      start({ engine: 'openai', gpu: 'cuda:0' }),
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', engine: 'openai', gpu: 'cuda:1' }),
    );
    expect(s.activeStream?.gpu).toBe('any');
  });

  it('a run that holds only Gemini carries no card', () => {
    const s = analysisSlice.reducer(
      start({ engine: 'gemini' }),
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', engine: 'gemini' }),
    );
    expect(s.activeStream).toMatchObject({ engine: 'gemini', gpu: undefined });
  });

  it('a Gemini tick never narrows an endpoint snapshot (the snapshot only widens until the run ends; fails closed)', () => {
    const s = analysisSlice.reducer(
      start({ engine: 'openai', gpu: 'cuda:0' }),
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', engine: 'gemini' }),
    );
    expect(s.activeStream).toMatchObject({ engine: 'openai', gpu: 'cuda:0' });
  });

  /* Review pass 5 (N) — a mixed-split run stamps only the switched-to targets; the other phase still
     holds its own card, so a tick may only widen what the snapshot holds. */
  describe('never narrows (pass 5, N)', () => {
    const qwenOnCuda1 = { qwenDeviceKey: 'cuda:1', families: { qwen: 'cuda' } };
    const shares = (snap: AnalysisStreamSnapshot | null | undefined) =>
      analyzerSharesGenerationDevice({
        engine: snap!.engine!,
        endpointGpu: snap!.gpu,
        sessionModelKey: 'qwen3-tts-0.6b',
        values: undefined,
        reported: qwenOnCuda1,
      });

    it('a local snapshot stays local (and holding) when a stamped tick says openai/none', () => {
      const s = analysisSlice.reducer(
        start({ engine: 'local', gpu: 'cuda:1' }),
        analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', engine: 'openai', gpu: 'none' }),
      );
      expect(s.activeStream).toMatchObject({ engine: 'local', gpu: 'cuda:1' });
      expect(shares(s.activeStream)).toBe(true);
    });

    it('a cold-boot openai snapshot with no card reads as any, so an openai/none tick stays fail-closed', () => {
      const s = analysisSlice.reducer(
        start({ engine: 'openai', gpu: undefined }),
        analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', engine: 'openai', gpu: 'none' }),
      );
      expect(s.activeStream).toMatchObject({ engine: 'openai', gpu: 'any' });
      expect(shares(s.activeStream)).toBe(true);
    });

    it('a single-primary openai/none run that switches to openai/none stays off every card', () => {
      const s = analysisSlice.reducer(
        start({ engine: 'openai', gpu: 'none' }),
        analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', engine: 'openai', gpu: 'none' }),
      );
      expect(s.activeStream).toMatchObject({ engine: 'openai', gpu: 'none' });
      expect(shares(s.activeStream)).toBe(false);
    });
  });

  it('a tick that names no engine leaves engine and gpu alone', () => {
    const s = analysisSlice.reducer(
      start({ engine: 'openai', gpu: 'cuda:0' }),
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 1, lastTickAt: 5000 }),
    );
    expect(s.activeStream).toMatchObject({ engine: 'openai', gpu: 'cuda:0' });
  });

  it('another manuscript\'s tick is ignored', () => {
    const s = analysisSlice.reducer(
      start({ engine: 'openai', gpu: 'none' }),
      analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'other', engine: 'local' }),
    );
    expect(s.activeStream).toMatchObject({ engine: 'openai', gpu: 'none' });
  });
});
