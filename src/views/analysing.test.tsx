// Pairs with docs/features/archive/04-analysing-view-progress.md

import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { uiSlice, uiActions } from '../store/ui-slice';
import { castSlice } from '../store/cast-slice';
import {
  analysisSlice,
  analysisActions,
  restoredModelPair,
  type AnalysisStreamSnapshot,
} from '../store/analysis-slice';
import { accountSlice } from '../store/account-slice';
import { bookMetaSlice } from '../store/book-meta-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { librarySlice } from '../store/library-slice';
import { loadedPair } from '../store/loaded-book-slice.test-helpers';
import { AnalysingView } from './analysing';
import { castGateMiddleware } from '../store/cast-gate';
import { WIKI_BASE } from '../lib/wiki-links';
import { RESTRUCTURING_REASON } from '../store/restructure-lock';
import type { AnalyseOpts, AnalysisLiveInfo } from '../lib/api';
import type {
  AnalyseResponse,
  BookStateResponse,
  Character,
  DroppedQuotesResponse,
  LibraryBook,
} from '../lib/types';

/* Captured handlers so tests can drive phase/log events at will. */
let capturedOpts: AnalyseOpts | undefined;
let capturedSubsetCall: { chapterIds: number[]; opts: AnalyseOpts | undefined } | undefined;
let resolveSubset: ((value: AnalyseResponse) => void) | undefined;
let rejectSubset: ((reason?: unknown) => void) | undefined;
let getBookStateImpl:
  | ((bookId: string, signal?: AbortSignal) => Promise<BookStateResponse | null>)
  | undefined;
let getDroppedQuotesImpl: ((bookId: string) => Promise<DroppedQuotesResponse>) | undefined;
/* Per-test override — when set, the analyseManuscript mock rejects with
   this error instead of returning a never-resolving promise. Lets tests
   exercise the view's catch branches (cast_incomplete,
   stage1_shrink_refused, etc.) without rewiring the whole mock. */
let analyseManuscriptRejection: unknown | undefined;
/* Every analyseManuscript (main POST) call, with its signal (#3435). */
let analyseManuscriptCalls: Array<AbortSignal | undefined> = [];
const loadAnalyzerSpy = vi.fn();
const unloadAnalyzerSpy = vi.fn();
const unloadSidecarSpy = vi.fn();
const getSidecarHealthSpy = vi.fn();
const getOllamaHealthSpy = vi.fn();
const getUserSettingsSpy = vi.fn();
const getCoverMetaSpy = vi.fn();

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api');
  return {
    ...actual,
    api: {
      ...actual.api,
      /* Never-resolving so the view stays mounted in its "streaming" state
         for the duration of the test. */
      analyseManuscript: (_id: string, opts?: AnalyseOpts) => {
        capturedOpts = opts;
        analyseManuscriptCalls.push(opts?.signal);
        if (analyseManuscriptRejection !== undefined) {
          return Promise.reject(analyseManuscriptRejection);
        }
        return new Promise<AnalyseResponse>(() => {});
      },
      /* Subset retry — captures the chapter ids + opts and exposes a
         manual resolver so tests can simulate a successful retry. */
      /* Plan 291 — the cast gate's busy check, when a test wires the gate. */
      getBookBusy: () => new Promise(() => {}),
      runAnalysisForChapters: (_id: string, chapterIds: number[], opts?: AnalyseOpts) => {
        capturedSubsetCall = { chapterIds, opts };
        return new Promise<AnalyseResponse>((resolve, reject) => {
          resolveSubset = resolve;
          rejectSubset = reject;
        });
      },
      getBookState: (bookId: string, signal?: AbortSignal) =>
        getBookStateImpl ? getBookStateImpl(bookId, signal) : Promise.reject(new Error('no impl')),
      getDroppedQuotes: (bookId: string) =>
        getDroppedQuotesImpl
          ? getDroppedQuotesImpl(bookId)
          : Promise.resolve({ manuscriptId: 'm1', batches: [] }),
      getOllamaHealth: () => getOllamaHealthSpy(),
      getUserSettings: () => getUserSettingsSpy(),
      getCoverMeta: (bookId: string) => getCoverMetaSpy(bookId),
      getSidecarHealth: () => getSidecarHealthSpy(),
      loadAnalyzer: () => loadAnalyzerSpy(),
      unloadAnalyzer: () => unloadAnalyzerSpy(),
      loadSidecar: () => Promise.resolve({ status: 'ready' as const }),
      unloadSidecar: () => unloadSidecarSpy(),
    },
  };
});

beforeEach(() => {
  capturedOpts = undefined;
  capturedSubsetCall = undefined;
  resolveSubset = undefined;
  rejectSubset = undefined;
  getBookStateImpl = undefined;
  getDroppedQuotesImpl = undefined;
  analyseManuscriptRejection = undefined;
  analyseManuscriptCalls = [];
  loadAnalyzerSpy.mockReset();
  unloadAnalyzerSpy.mockReset();
  unloadSidecarSpy.mockReset();
  getSidecarHealthSpy.mockReset();
  getOllamaHealthSpy.mockReset();
  getUserSettingsSpy.mockReset();
  getCoverMetaSpy.mockReset();
  getCoverMetaSpy.mockReturnValue(new Promise(() => {}));
  /* #5127 — the view re-reads the settings on mount. Never settles by default,
     so a test's own account state stays as it seeded it. */
  getUserSettingsSpy.mockReturnValue(new Promise(() => {}));
  getSidecarHealthSpy.mockResolvedValue({ status: 'reachable', url: '(test)', modelLoaded: false });
  loadAnalyzerSpy.mockResolvedValue({ status: 'ready' as const });
  unloadAnalyzerSpy.mockResolvedValue({ status: 'unloaded' as const });
  unloadSidecarSpy.mockResolvedValue({ status: 'idle' as const });
  /* Default to "reachable AND model resident" — the analysis effect is
     gated on isAnalyzerReady, so tests that drive phase/log events
     through capturedOpts need the analysis to actually have fired.
     Tests that specifically exercise the not-resident state override
     this in-line. */
  getOllamaHealthSpy.mockResolvedValue({
    status: 'reachable',
    url: '(test)',
    models: ['qwen3.5:4b'],
    expectedModel: 'qwen3.5:4b',
    modelPulled: true,
    resident: ['qwen3.5:4b'],
    modelResident: true,
  });
});

function renderView(bookId?: string) {
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      cast: castSlice.reducer,
      analysis: analysisSlice.reducer,
      account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      notifications: notificationsSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
    },
  });
  /* The cast slice holds m1: the open book (store/open-book.ts). */
  store.dispatch(
    manuscriptSlice.actions.uploadComplete({
      manuscriptId: 'm1',
      title: 'm1',
      format: 'plaintext',
      wordCount: 0,
      byteSize: 0,
      uploadedAt: new Date(0).toISOString(),
      sourceText: '',
    }),
  );
  return {
    store,
    ...render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId={bookId}
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    ),
  };
}

/* F3 (#3169 fix wave) — same store shape as renderView, but with no
   manuscriptId prop at all (the "browser tab lost its in-progress upload"
   case the view's own "No manuscript loaded" banner already handles). */
function renderViewWithoutManuscript() {
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      cast: castSlice.reducer,
      analysis: analysisSlice.reducer,
      account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
  });
  return {
    store,
    ...render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId={undefined}
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    ),
  };
}

/* The analysis effect is gated on (a) the probe useEffect having
   resolved getOllamaHealth at least once with modelResident=true so
   isAnalyzerReady flips on, AND (b) the user clicking the "Start
   analysis" button (analysisStarted state). Tests that drive
   phase/log events through capturedOpts therefore need to wait for
   the button to enable, click it, and then wait for the analysis
   fetch to be captured. This helper bundles the whole dance. */
async function renderViewWaitingForAnalysis() {
  const result = renderView();
  const startBtn = await screen.findByRole('button', { name: /start analysis/i });
  await act(async () => {
    fireEvent.click(startBtn);
  });
  await waitFor(() => expect(capturedOpts).toBeDefined());
  return result;
}

/* The StickyAnalysisBar mirrors the active PhaseCard's model chip while a
   run is in flight, so `phase-model-chip-${phaseId}` can match twice once
   isAnalysisRunning flips on. Resolve to the PhaseCard's own copy (the one
   NOT inside the sticky bar) so assertions target the card the bug is
   about, not its sticky-bar echo. */
function getPhaseCardChip(phaseId: number) {
  const chip = screen
    .getAllByTestId(`phase-model-chip-${phaseId}`)
    .find((el) => !el.closest('[data-testid="sticky-analysis-bar"]'));
  if (!chip) throw new Error(`no non-sticky-bar phase-model-chip-${phaseId} found`);
  return chip;
}

/* Bug #3169: derivePhaseState's frontier rule used to fire for phase 0 even
   before any run started (maxPhase defaults to 0, which IS phase 0's id),
   so a freshly-mounted idle view rendered phase 0 with a spinner and the
   "· streaming" chip — a reader reported a long wait on a screen that looked
   busy; an idle page that looks busy invites exactly that. */
describe('AnalysingView — idle phase 0 is not rendered as active before start (#3169)', () => {
  it('renders phase 0 as pending (no streaming) on a freshly mounted view with no snapshot and no click', async () => {
    renderView();
    /* Wait for the analyzer probe to resolve so the button is fully
       settled — the view is idle either way (no click, no snapshot). */
    await screen.findByRole('button', { name: /start analysis/i });
    const chip = getPhaseCardChip(0);
    expect(chip).toHaveAttribute('data-phase-state', 'pending');
    expect(chip).not.toHaveTextContent('streaming');
  });

  it('renders phase 0 as streaming once "Start analysis" is clicked', async () => {
    await renderViewWaitingForAnalysis();
    const chip = getPhaseCardChip(0);
    expect(chip).toHaveAttribute('data-phase-state', 'streaming');
    expect(chip).toHaveTextContent('streaming');
  });

  /* F3 (#3169 fix wave) — `activeStreamSnapshot?.manuscriptId ===
     manuscriptId` reads `undefined === undefined` as true when BOTH sides
     are absent (no manuscriptId prop, no snapshot), which used to render an
     idle view as active. Must go red without the `!!manuscriptId` guard. */
  it('renders phase 0 as pending (no streaming) with no manuscriptId and no snapshot', async () => {
    renderViewWithoutManuscript();
    /* No manuscriptId means no "Start analysis" button (gated on
       `manuscriptId &&`) — wait on the view's own "no manuscript" banner
       to settle instead, so the phase-card assertion below isn't racing a
       still-mounting tree. */
    await screen.findByText('No manuscript loaded');
    const chip = getPhaseCardChip(0);
    expect(chip).toHaveAttribute('data-phase-state', 'pending');
    expect(chip).not.toHaveTextContent('streaming');
  });
});

describe('AnalysingView — live ticker (regression for stuck-chapter screenshot bug)', () => {
  it('renders one row per in-flight chapter so a slow chapter does not hide concurrent progress', async () => {
    await renderViewWaitingForAnalysis();

    const live: AnalysisLiveInfo = {
      totalChapters: 7,
      chapters: [
        { chapterIndex: 2, chapterTitle: 'DAY ONE', elapsedMs: 4 * 60_000 + 15_000, estMs: 21_000 },
        { chapterIndex: 7, chapterTitle: 'DAY SIX', elapsedMs: 8_000, estMs: 123_000 },
      ],
    };

    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 1, progress: 0.56, live });
    });

    /* Both chapters render — the screenshot bug was that only "Chapter 2/7"
       (the oldest in-flight) was visible while chapters 6 & 7 ran behind it. */
    expect(screen.getByText('Chapter 2/7')).toBeInTheDocument();
    expect(screen.getByText('Chapter 7/7')).toBeInTheDocument();
    expect(screen.getByText('DAY ONE')).toBeInTheDocument();
    expect(screen.getByText('DAY SIX')).toBeInTheDocument();

    /* The chapter that's run far past its estimate is flagged "over budget";
       the freshly-started one is not. */
    const overBudget = screen.getAllByText('over budget');
    expect(overBudget).toHaveLength(1);
  });

  it('#3084 wave 3d review pass 4 (J) — a phase event naming the run engine after a fallback switch updates the snapshot engine/gpu, from either phase', async () => {
    const { store } = await renderViewWaitingForAnalysis();
    act(() => {
      /* Start the snapshot as an off-card endpoint run (ticks only widen, so seed it directly). */
      store.dispatch(analysisActions.setActiveStream({ ...store.getState().analysis.activeStream!, engine: 'openai', gpu: 'none' }));
    });
    expect(store.getState().analysis.activeStream).toMatchObject({ engine: 'openai', gpu: 'none' });
    /* Phase 1 is the frontier; a lagging phase-0 tick carries the switch. */
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 1, progress: 0.1 });
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.9, analysisEngine: 'local' });
    });
    expect(store.getState().analysis.activeStream).toMatchObject({ engine: 'local', gpu: undefined });
  });

  it('#3084 wave 3d review pass 5 (O) — the frontier phase own tick carries the run engine/gpu into the snapshot too', async () => {
    const { store } = await renderViewWaitingForAnalysis();
    act(() => {
      store.dispatch(analysisActions.setActiveStream({ ...store.getState().analysis.activeStream!, engine: 'openai', gpu: 'none' }));
    });
    /* Phase 0 is the first and so the frontier phase: this tick takes the frontier branch. */
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.1, analysisEngine: 'local' });
    });
    expect(store.getState().analysis.activeStream).toMatchObject({ engine: 'local', phaseId: 0 });
  });

  it('keeps BOTH pipelined phases live at once (Phase 0 + Phase 1 tickers do not clobber each other)', async () => {
    await renderViewWaitingForAnalysis();

    /* Split-analyzer pipelining: Phase 0 (cast) and Phase 1 (attribution)
       emit interleaved `phase` events, each with its OWN live payload. The
       bug was a single shared `live`/`phase` state — the later event wiped
       the earlier one, so the active card + its timer flip-flopped between
       the two phases (the 5:59 ↔ 45:33 flicker the user filmed). */
    const castLive: AnalysisLiveInfo = {
      totalChapters: 9,
      chapters: [{ chapterIndex: 8, chapterTitle: 'CAST CH8', elapsedMs: 476_000, estMs: 2_066_000 }],
    };
    const attribLive: AnalysisLiveInfo = {
      totalChapters: 9,
      chapters: [{ chapterIndex: 1, chapterTitle: 'ATTRIB CH1', elapsedMs: 184_000, estMs: 362_000 }],
    };

    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.6, live: castLive });
      capturedOpts?.onPhase?.({ phaseId: 1, progress: 0.1, live: attribLive });
    });

    // Both phase tickers stay on screen simultaneously — neither overwrites the other.
    expect(screen.getByText('CAST CH8')).toBeInTheDocument();
    expect(screen.getByText('ATTRIB CH1')).toBeInTheDocument();
  });

  it('keeps a phase headline STICKY across a mid-phase tick that carries no live payload', async () => {
    await renderViewWaitingForAnalysis();

    /* Regression for the e2e timeout (#930 follow-up): the server (and the
       mock) emit `live` only while a chapter is in flight; a later same-phase
       tick can arrive with no `live` (progress still < 1). The ticker MUST
       persist that phase's last live rather than blanking — otherwise the
       headline flickers out mid-phase and a poller waiting on it hangs. */
    act(() => {
      capturedOpts?.onPhase?.({
        phaseId: 0,
        progress: 0.5,
        live: {
          totalChapters: 2,
          chapters: [
            {
              chapterIndex: 1,
              chapterTitle: 'Chapter 1',
              elapsedMs: 1000,
              estMs: 2000,
              sentencesDone: 60,
              sentencesTotal: 120,
              inSentenceMode: true,
            },
          ],
        },
      });
    });
    expect(screen.getByText(/Attributed ~60 of ~120 sentences/)).toBeInTheDocument();

    // A later mid-phase tick with NO live (progress still < 1) must NOT blank it.
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.8 });
    });
    expect(screen.getByText(/Attributed ~60 of ~120 sentences/)).toBeInTheDocument();
  });

  it('stops showing a phase ticker once that phase completes (progress 1), without disturbing the other phase', async () => {
    await renderViewWaitingForAnalysis();

    act(() => {
      capturedOpts?.onPhase?.({
        phaseId: 0,
        progress: 0.6,
        live: { totalChapters: 9, chapters: [{ chapterIndex: 8, chapterTitle: 'CAST CH8', elapsedMs: 1000, estMs: 2000 }] },
      });
      capturedOpts?.onPhase?.({
        phaseId: 1,
        progress: 0.1,
        live: { totalChapters: 9, chapters: [{ chapterIndex: 1, chapterTitle: 'ATTRIB CH1', elapsedMs: 1000, estMs: 2000 }] },
      });
    });
    expect(screen.getByText('CAST CH8')).toBeInTheDocument();

    // Phase 0 completes (progress 1) — it reads as done, so its ticker is no
    // longer rendered, but Phase 1's ticker is untouched.
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 1 });
    });
    expect(screen.queryByText('CAST CH8')).not.toBeInTheDocument();
    expect(screen.getByText('ATTRIB CH1')).toBeInTheDocument();
  });

  it('hides the ticker entirely when no chapters are in flight (between completion and next start)', async () => {
    await renderViewWaitingForAnalysis();

    act(() => {
      capturedOpts?.onPhase?.({
        phaseId: 1,
        progress: 0.4,
        live: { totalChapters: 7, chapters: [] },
      });
    });

    expect(screen.queryByText(/Chapter \d+\/7/)).not.toBeInTheDocument();
  });
});

describe('AnalysingView — streaming heartbeat indicator', () => {
  it('renders a "Receiving response" line under the active phase when a heartbeat arrives', async () => {
    await renderViewWaitingForAnalysis();

    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.4 });
      capturedOpts?.onHeartbeat?.({
        phaseId: 0,
        receivedBytes: 18_432, // ≈ 18 KB
        charsPerSec: 340,
        elapsedMs: 12_500,
        sinceLastChunkMs: 1_200,
      });
    });

    expect(screen.getByText(/Receiving response/i)).toBeInTheDocument();
    expect(screen.getByText(/18 KB/)).toBeInTheDocument();
    expect(screen.getByText(/340 chars\/s/)).toBeInTheDocument();
    expect(screen.getByText(/last chunk 1s ago/)).toBeInTheDocument();
  });

  it("clears the previous phase's heartbeat the moment the active phase advances", async () => {
    await renderViewWaitingForAnalysis();

    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.4 });
      capturedOpts?.onHeartbeat?.({
        phaseId: 0,
        receivedBytes: 4096,
        charsPerSec: 100,
        elapsedMs: 5_000,
        sinceLastChunkMs: 800,
      });
    });
    expect(screen.getByText(/Receiving response/i)).toBeInTheDocument();

    /* Phase advances to 1 — stage 0's heartbeat should disappear, no new
       heartbeat for stage 1 yet so nothing renders. */
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 1, progress: 0.05 });
    });
    expect(screen.queryByText(/Receiving response/i)).not.toBeInTheDocument();
  });

  it('renders a "Throttling …" pill on a throttle SSE event and replaces the heartbeat while active', async () => {
    /* Limiter just blocked an outbound call for 5s. The pill replaces
       the heartbeat row so the user knows the wait is *intentional*,
       not a hang — fixes the "is it stuck?" question the old silent
       wait raised. */
    await renderViewWaitingForAnalysis();

    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 1, progress: 0.4 });
      capturedOpts?.onHeartbeat?.({
        phaseId: 1,
        receivedBytes: 1024,
        charsPerSec: 100,
        elapsedMs: 2_000,
        sinceLastChunkMs: 200,
      });
    });
    expect(screen.getByText(/Receiving response/i)).toBeInTheDocument();

    act(() => {
      capturedOpts?.onThrottle?.({
        phaseId: 1,
        chapterIndex: 3,
        model: 'gemini-3.1-flash-lite',
        waitMs: 5_000,
        reason: 'rpm',
      });
    });

    expect(screen.getByText(/Throttling Gemini 3.1 Flash Lite/i)).toBeInTheDocument();
    expect(screen.getByText(/requests-per-minute cap/i)).toBeInTheDocument();
    /* Heartbeat row hides while the pill is active. */
    expect(screen.queryByText(/Receiving response/i)).not.toBeInTheDocument();
  });

  it('shows "Reading the manuscript…" while the SSE is connecting and no log lines have arrived yet', async () => {
    /* On a cold server the first 2-3s after click are spent in
       getOrHydrateManuscript re-parsing the EPUB. The screen used to
       look frozen during that window — phase 0 active spinner, 0%
       progress, no log lines, nothing else. The bridging status fills
       that silent gap so the click doesn't look like a no-op. */
    await renderViewWaitingForAnalysis();

    /* Right after the fetch fires, the analysis useEffect sets conn
       to 'connecting'. No phase/log events have arrived yet because
       capturedOpts hasn't been called. The bridging line should
       appear under the active phase. */
    expect(screen.getByText(/Reading the manuscript \(parsing chapters\)…/)).toBeInTheDocument();

    /* Once the first phase event lands, conn flips to 'streaming' and
       the bridging line drops out (the live log + heartbeat take over). */
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.05 });
      capturedOpts?.onLog?.({ phaseId: 0, message: 'Manuscript: 103,102 words, …' });
    });
    expect(
      screen.queryByText(/Reading the manuscript \(parsing chapters\)…/),
    ).not.toBeInTheDocument();
  });

  it('flags as Stalled only past the engine-specific threshold (60s for local Ollama, 8s for cloud)', async () => {
    /* Default renderView uses qwen3.5:4b (local) → 60s stall threshold.
       12s is normal for constrained-decoding bursts and should NOT flag
       as stalled (was the false-alarm bug we got from re-using cloud's
       8s threshold). */
    await renderViewWaitingForAnalysis();

    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.6 });
      capturedOpts?.onHeartbeat?.({
        phaseId: 0,
        receivedBytes: 12_000,
        charsPerSec: 200,
        elapsedMs: 30_000,
        sinceLastChunkMs: 12_000,
      });
    });
    expect(screen.getByText(/Receiving response/)).toBeInTheDocument();
    expect(screen.queryByText(/Stalled/)).not.toBeInTheDocument();

    /* A real local stall (past 60s) should flag. */
    act(() => {
      capturedOpts?.onHeartbeat?.({
        phaseId: 0,
        receivedBytes: 12_000,
        charsPerSec: 200,
        elapsedMs: 90_000,
        sinceLastChunkMs: 70_000, // 70s — past the local 60s threshold
      });
    });
    expect(screen.getByText(/Stalled/)).toBeInTheDocument();
    expect(screen.queryByText(/Receiving response/)).not.toBeInTheDocument();
  });
});

describe('AnalysingView — Phase 0a live cast preview', () => {
  const makeChar = (id: string, name: string): Character => ({
    id,
    name,
    role: 'role',
    color: id,
    voiceState: 'generated',
  });

  it('does not render the cast preview before any cast-update has arrived', () => {
    renderView();
    /* Phase 0 is active by default; no characters yet → no preview. */
    expect(screen.queryByText(/Cast so far/i)).not.toBeInTheDocument();
  });

  it('renders the running roster as cast-update events arrive, growing chapter-by-chapter', async () => {
    await renderViewWaitingForAnalysis();

    /* Chapter 1 lands — narrator + Wren. */
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.05 });
      capturedOpts?.onCastUpdate?.({
        characters: [makeChar('narrator', 'Narrator'), makeChar('wren', 'Wren')],
      });
    });
    expect(screen.getByText(/Cast so far · 2 characters/)).toBeInTheDocument();
    expect(screen.getByText('Wren')).toBeInTheDocument();

    /* Chapter 5 lands — adds Marlow. */
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.4 });
      capturedOpts?.onCastUpdate?.({
        characters: [
          makeChar('narrator', 'Narrator'),
          makeChar('wren', 'Wren'),
          makeChar('marlow', 'Marlow'),
        ],
      });
    });
    expect(screen.getByText(/Cast so far · 3 characters/)).toBeInTheDocument();
    expect(screen.getByText('Marlow')).toBeInTheDocument();
  });

  it('keeps the cast preview visible under Phase 0 after the active phase advances (regression: model-switch retry on a fully-cached Phase 0 was wiping the chips from the UI even though the cast slice still held them)', async () => {
    await renderViewWaitingForAnalysis();

    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 1 });
      capturedOpts?.onCastUpdate?.({
        characters: [makeChar('narrator', 'Narrator'), makeChar('wren', 'Wren')],
      });
      /* Now Phase 1 (attribution) becomes active. */
      capturedOpts?.onPhase?.({ phaseId: 1, progress: 0.05 });
    });

    /* Cast roster is Phase 0's outcome — must remain visible after Phase 0
       completes. The chips render under Phase 0's row regardless of which
       phase is currently active. */
    expect(screen.getByText(/Cast so far · 2 characters/)).toBeInTheDocument();
    expect(screen.getByText('Narrator')).toBeInTheDocument();
    expect(screen.getByText('Wren')).toBeInTheDocument();
  });
});

/* Regression for "neither the total estimate at the top get refreshed" —
   the static describeSize() string is Gemini-calibrated (22ms/word) and
   overshoots local Ollama by 3-5×, so the heading must swap to the
   server-supplied wall-clock projection the moment the first chapter
   completes. */
describe('AnalysingView — total ETA refresh', () => {
  it('shows the static describeSize until the server emits its first eta', () => {
    renderView();
    /* 2440 words × 22ms/word ≈ 54s → "under 90 seconds". */
    expect(screen.getByText(/usually under 90 seconds/i)).toBeInTheDocument();
    expect(screen.queryByText(/remaining at the current pace/i)).not.toBeInTheDocument();
  });

  it('swaps the heading to the refined remaining estimate when an eta event arrives', async () => {
    await renderViewWaitingForAnalysis();

    act(() => {
      /* Server's projection after observing a few slow Ollama chapters —
         the heading must reflect this, not the canned 22ms/word figure. */
      capturedOpts?.onEta?.({ remainingMs: 4 * 60_000 });
    });

    expect(screen.getByText(/~4 minutes remaining at the current pace/i)).toBeInTheDocument();
    expect(screen.queryByText(/usually under 90 seconds/i)).not.toBeInTheDocument();
  });

  it('keeps the refined estimate live across subsequent eta updates', async () => {
    await renderViewWaitingForAnalysis();

    act(() => {
      capturedOpts?.onEta?.({ remainingMs: 8 * 60_000 });
    });
    expect(screen.getByText(/~8 minutes remaining/i)).toBeInTheDocument();

    /* A later chapter completes — fresher rate brings the estimate down. */
    act(() => {
      capturedOpts?.onEta?.({ remainingMs: 5 * 60_000 });
    });
    expect(screen.getByText(/~5 minutes remaining/i)).toBeInTheDocument();
    expect(screen.queryByText(/~8 minutes remaining/i)).not.toBeInTheDocument();
  });
});

/* Analyzer Load/Stop pill is the only way users have to free GPU memory
   without killing processes. If the Load click stops auto-evicting TTS,
   loading the analyzer on a tight-VRAM box would OOM the new model — the
   whole point of the auto-evict-with-banner flow. */
describe('AnalysingView — analyzer Load button auto-evicts TTS', () => {
  /* Render WITHOUT a manuscriptId so the auto-start analyseManuscript
     effect doesn't flip conn into 'connecting' (which would push the pill
     into 'loading' state with Stop disabled). The pill is meant to render
     even pre-analysis so the user can pre-warm Ollama from this screen. */
  function renderNoManuscript() {
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    return render(
      <Provider store={store}>
        <AnalysingView manuscriptId={null} title="Demo" wordCount={500} onComplete={() => {}} />
      </Provider>,
    );
  }

  it('unloads the TTS sidecar before warming the analyzer when both compete for VRAM', async () => {
    /* Sidecar has a model loaded → unloading it should fire AND the banner
       should surface so the user knows the swap happened. */
    getSidecarHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      modelLoaded: true,
    });
    /* Override the default-resident probe so the Load button is visible
       (it only appears when the analyzer is NOT resident). */
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: ['qwen3.5:4b'],
      expectedModel: 'qwen3.5:4b',
      modelPulled: true,
      resident: [],
      modelResident: false,
    });

    renderNoManuscript();

    /* Wait for the initial health probe to settle so the pill is rendered. */
    const loadBtn = await screen.findByRole('button', { name: /load model \(analyzer\)/i });
    await act(async () => {
      fireEvent.click(loadBtn);
    });

    await waitFor(() => expect(unloadSidecarSpy).toHaveBeenCalledTimes(1));
    expect(loadAnalyzerSpy).toHaveBeenCalledTimes(1);
    /* Auto-evict banner — the user must see that loading the analyzer
       freed VRAM from TTS, otherwise the swap is silent and confusing. */
    expect(await screen.findByText(/Voice engine unloaded to free VRAM/i)).toBeInTheDocument();
  });

  it('does not surface the eviction banner when TTS had no model loaded to begin with', async () => {
    /* No-op unload should still fire (Ollama hates surprise state), but
       the banner lies if it pretends VRAM was freed when it wasn't. */
    getSidecarHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      modelLoaded: false,
    });
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: ['qwen3.5:4b'],
      expectedModel: 'qwen3.5:4b',
      modelPulled: true,
      resident: [],
      modelResident: false,
    });

    renderNoManuscript();
    const loadBtn = await screen.findByRole('button', { name: /load model \(analyzer\)/i });
    await act(async () => {
      fireEvent.click(loadBtn);
    });

    await waitFor(() => expect(loadAnalyzerSpy).toHaveBeenCalled());
    expect(screen.queryByText(/Voice engine unloaded to free VRAM/i)).not.toBeInTheDocument();
  });

  /* Regression (#3/#4): the view judged residency on `modelResident` — the
     CONFIGURED DEFAULT's residency — so a run on a non-default model showed
     "Load model" mid-analysis and auto-warmed the default behind the user's
     back. Readiness/auto-warm now key off the RUN model's residency. */
  it('keys readiness/auto-warm off the RUN model, not the configured default', async () => {
    /* Run executes on llama3.1:8b (resident); the server default qwen3.5:4b is
       NOT resident (modelResident:false). The view must read as ready and must
       NOT auto-warm the default. */
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: ['llama3.1:8b'],
      expectedModel: 'qwen3.5:4b',
      modelPulled: true,
      resident: ['llama3.1:8b'],
      modelResident: false,
    });
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          title="t"
          wordCount={100}
          model="llama3.1:8b"
          onComplete={() => {}}
        />
      </Provider>,
    );
    /* Probe resolves → run model resident → ready: no Load button, no auto-warm
       of the default. (Before the fix, auto-warm fired loadAnalyzer here.) */
    await waitFor(() => expect(getOllamaHealthSpy).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /load model \(analyzer\)/i }),
      ).not.toBeInTheDocument(),
    );
    expect(loadAnalyzerSpy).not.toHaveBeenCalled();
  });

  /* Regression: before the fix, loadAnalyzer returning {status:'error', …}
     was silently discarded. The pill stayed on "Loading…" until the probe
     ticked it back to idle, and the user never learned why. Surface the
     daemon's error string so the failure is visible. */
  it('surfaces the error message when loadAnalyzer resolves with status:error', async () => {
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: ['qwen3.5:4b'],
      expectedModel: 'qwen3.5:4b',
      modelPulled: true,
      resident: [],
      modelResident: false,
    });
    loadAnalyzerSpy.mockResolvedValue({
      status: 'error' as const,
      error: 'Ollama /api/generate returned 503',
    });

    renderNoManuscript();
    const loadBtn = await screen.findByRole('button', { name: /load model \(analyzer\)/i });
    await act(async () => {
      fireEvent.click(loadBtn);
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Ollama \/api\/generate returned 503/i,
    );
  });

  it('surfaces a fetch failure when loadAnalyzer throws', async () => {
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: ['qwen3.5:4b'],
      expectedModel: 'qwen3.5:4b',
      modelPulled: true,
      resident: [],
      modelResident: false,
    });
    loadAnalyzerSpy.mockRejectedValue(new Error('Failed to fetch'));

    renderNoManuscript();
    const loadBtn = await screen.findByRole('button', { name: /load model \(analyzer\)/i });
    await act(async () => {
      fireEvent.click(loadBtn);
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't reach Ollama/i);
  });

  it('hides the analyzer pill when a cloud (Gemini) model is selected — nothing to load locally', () => {
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          title="Demo"
          wordCount={500}
          model="gemini-2.5-flash"
          onComplete={() => {}}
        />
      </Provider>,
    );
    /* Gemini has no local lifecycle to manage; the analyzer pill should be
       absent (the original ConnPill renders instead). */
    expect(
      screen.queryByRole('button', { name: /load model \(analyzer\)/i }),
    ).not.toBeInTheDocument();
  });
});

/* #1929: the analyzer pill on this screen ran its own Load/Stop lifecycle,
   parallel to (and repeating both defects already fixed for the voice-engine
   pill in `useTtsLifecycle`/#1930):

     1. `handleStopAnalyzer` used to set the optimistic pending state straight
        to 'idle', so the pill read "Analyzer idle · Load model" — inviting a
        Load click against a model that hadn't actually unloaded yet — while
        `api.unloadAnalyzer()` was still in flight.
     2. The screen's own 30s /health-adjacent poll (the `getOllamaHealth`
        effect below) unconditionally cleared `pendingAnalyzerPill` on every
        tick, with no in-flight guard — so a poll tick landing mid-unload (or
        mid-load; `handleLoadAnalyzer` awaits `api.unloadSidecar()`, the TTS
        route #1921 moved to a 90s budget) would revert the pill to a stale
        reading while the real operation was still running.

   Mirrors `src/lib/use-tts-lifecycle.ts`'s `doStop`/`doLoad`: pending goes to
   'unloading' (not 'idle') on Stop, and an in-flight ref counter guards the
   poll's unconditional clear in both `.then` and `.catch`. */
describe('AnalysingView — analyzer pill Stop/Load in-flight guard (#1929)', () => {
  function renderNoManuscript() {
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    return render(
      <Provider store={store}>
        <AnalysingView manuscriptId={null} title="Demo" wordCount={500} onComplete={() => {}} />
      </Provider>,
    );
  }

  it('shows "Stopping analyzer…" with the action disabled until unloadAnalyzer actually resolves', async () => {
    /* Default beforeEach mock already reads as resident (modelResident:
       true, resident: ['qwen3.5:4b']) — the pill starts 'ready' with a Stop
       button. Hold unloadAnalyzer open so we can assert mid-flight. */
    let resolveUnload: (v: { status: string }) => void = () => {};
    unloadAnalyzerSpy.mockReturnValueOnce(
      new Promise((r) => {
        resolveUnload = r;
      }),
    );

    renderNoManuscript();
    const stopBtn = await screen.findByRole('button', { name: /^stop \(analyzer\)$/i });
    await act(async () => {
      fireEvent.click(stopBtn);
    });

    const stoppingBtn = await screen.findByRole('button', { name: /^stopping…\s*\(analyzer\)$/i });
    expect(stoppingBtn).toBeDisabled();
    expect(screen.getByText(/stopping analyzer/i)).toBeInTheDocument();

    await act(async () => {
      resolveUnload({ status: 'unloaded' });
      await Promise.resolve();
    });
  });

  it('keeps the "unloading" pill across a poll tick while the analyzer unload is still in flight', async () => {
    /* Fake timers MUST be enabled before mount — the 30s poll's setInterval
       is created on mount, and switching to fake timers afterward does not
       retroactively convert an already-scheduled real timer, so a later
       switch would leave `advanceTimersByTimeAsync` unable to fire it.
       `findByRole`/`waitFor` also can't be used once fake timers are active
       (their internal polling hangs) — every lookup below is a synchronous
       query preceded by an explicit microtask flush via `act`. */
    vi.useFakeTimers();
    try {
      let resolveUnload: (v: { status: string }) => void = () => {};
      unloadAnalyzerSpy.mockReturnValueOnce(
        new Promise((r) => {
          resolveUnload = r;
        }),
      );

      renderNoManuscript();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const stopBtn = screen.getByRole('button', { name: /^stop \(analyzer\)$/i });
      await act(async () => {
        fireEvent.click(stopBtn);
        await Promise.resolve();
      });
      expect(screen.getByText(/stopping analyzer/i)).toBeInTheDocument();

      /* Advance past the 30s poll tick while the unload is STILL pending —
         getOllamaHealthSpy resolves (mocked as always resident) but must not
         clear the 'unloading' override. Fails against the old unguarded
         poll: after this tick, the pill would flip back to "Analyzer ready ·
         Stop" while the analyzer is still resident. */
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(screen.getByText(/stopping analyzer/i)).toBeInTheDocument();

      await act(async () => {
        resolveUnload({ status: 'unloaded' });
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the "unloading" pill across a poll tick whose health probe itself rejects (fetch failure) while the analyzer unload is still in flight', async () => {
    /* Same fake-timers rationale as the sibling `.then` test above — mirrors
       it exactly but drives the poll's OTHER branch: `getOllamaHealth()`
       itself REJECTING (a dead fetch), not merely resolving with a
       'reachable' status. No prior test drove this branch, so a mutation
       deleting the in-flight guard from the poll's `.catch` handler
       (analysing.tsx) killed nothing. */
    vi.useFakeTimers();
    try {
      let resolveUnload: (v: { status: string }) => void = () => {};
      unloadAnalyzerSpy.mockReturnValueOnce(
        new Promise((r) => {
          resolveUnload = r;
        }),
      );

      renderNoManuscript();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const stopBtn = screen.getByRole('button', { name: /^stop \(analyzer\)$/i });
      await act(async () => {
        fireEvent.click(stopBtn);
        await Promise.resolve();
      });
      expect(screen.getByText(/stopping analyzer/i)).toBeInTheDocument();

      /* The NEXT getOllamaHealth() call — the 30s poll tick below — rejects
         outright, landing in the probe's `.catch`, while the unload is
         STILL pending. Fails against an unguarded `.catch`: the pill would
         flip away from "Stopping analyzer…" (to the 'unreachable' reading)
         even though the unload the user asked for hasn't resolved yet. */
      getOllamaHealthSpy.mockRejectedValueOnce(new Error('probe failed'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(screen.getByText(/stopping analyzer/i)).toBeInTheDocument();

      await act(async () => {
        resolveUnload({ status: 'unloaded' });
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not leak the in-flight counter when handleStopAnalyzer\'s own catch throws (non-Error rejection)', async () => {
    /* `catch (e) { ...(e as Error).message... }` would throw a TypeError if
       `e` were not an Error — but production can't actually reach that:
       both `realUnloadAnalyzer` (src/lib/api.ts:7833) and
       `realGetOllamaHealth` only reject when `fetch` itself rejects, which
       throws a TypeError or DOMException — both of which carry `.message`.
       This test drives the throw with a synthetic `undefined` rejection
       (`mockRejectedValueOnce(undefined)`) purely to exercise the
       MECHANISM at that level: that throw escapes past the inner
       try/catch; only an outer try/finally around the whole handler can
       still decrement the in-flight counter. Without it, the counter is
       stuck at 1 forever and the poll's in-flight guard permanently refuses
       to clear `pendingAnalyzerPill` — the pill freezes on "Stopping
       analyzer…" even though the failed unload is long over.

       Fake timers again enabled before mount (same reasoning as above), so
       the 30s poll used to prove recovery is the SAME interval instance the
       throw happened under. */
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers();
    try {
      unloadAnalyzerSpy.mockRejectedValueOnce(undefined);

      renderNoManuscript();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const stopBtn = screen.getByRole('button', { name: /^stop \(analyzer\)$/i });
      await act(async () => {
        fireEvent.click(stopBtn);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      /* The escaping throw was expected — confirm it actually happened,
         otherwise this test would trivially pass without exercising the
         throw path at all. */
      expect(onUnhandled).toHaveBeenCalled();

      /* The pill is still reading the optimistic 'unloading' state (the
         catch's own cleanup line never ran, since the throw happened before
         it) — that alone is expected. What must NOT happen is the guard
         staying stuck: the next natural /health poll tick has to be able to
         clear it, which only happens if the in-flight counter was correctly
         decremented back to 0 despite the throw. */
      expect(screen.getByText(/stopping analyzer/i)).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      expect(screen.queryByText(/stopping analyzer/i)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('shows "Loading analyzer…" with the action disabled until handleLoadAnalyzer actually resolves', async () => {
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: ['qwen3.5:4b'],
      expectedModel: 'qwen3.5:4b',
      modelPulled: true,
      resident: [],
      modelResident: false,
    });
    let resolveLoad: (v: { status: string }) => void = () => {};
    loadAnalyzerSpy.mockReturnValueOnce(
      new Promise((r) => {
        resolveLoad = r;
      }),
    );

    renderNoManuscript();
    const loadBtn = await screen.findByRole('button', { name: /load model \(analyzer\)/i });
    await act(async () => {
      fireEvent.click(loadBtn);
    });

    const loadingBtn = await screen.findByRole('button', { name: /^loading…\s*\(analyzer\)$/i });
    expect(loadingBtn).toBeDisabled();
    expect(screen.getByText(/loading analyzer/i)).toBeInTheDocument();

    await act(async () => {
      resolveLoad({ status: 'ready' });
      await Promise.resolve();
    });
  });

  it('keeps the "loading" pill across a poll tick while handleLoadAnalyzer\'s unloadSidecar call is still in flight', async () => {
    /* handleLoadAnalyzer awaits api.unloadSidecar() BEFORE api.loadAnalyzer()
       — the TTS route #1921 moved to a 90s budget, so this call alone can
       outlive the 30s poll interval. Fake timers before mount + synchronous
       queries only, same reasoning as the Stop-side poll test above. */
    vi.useFakeTimers();
    try {
      getOllamaHealthSpy.mockResolvedValue({
        status: 'reachable',
        url: '(test)',
        models: ['qwen3.5:4b'],
        expectedModel: 'qwen3.5:4b',
        modelPulled: true,
        resident: [],
        modelResident: false,
      });
      let resolveUnloadSidecar: (v: { status: string }) => void = () => {};
      unloadSidecarSpy.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveUnloadSidecar = r;
          }),
      );

      renderNoManuscript();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const loadBtn = screen.getByRole('button', { name: /load model \(analyzer\)/i });
      await act(async () => {
        fireEvent.click(loadBtn);
        await Promise.resolve();
      });
      expect(screen.getByText(/loading analyzer/i)).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(screen.getByText(/loading analyzer/i)).toBeInTheDocument();

      await act(async () => {
        resolveUnloadSidecar({ status: 'idle' });
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not leak the in-flight counter when handleLoadAnalyzer\'s own catch throws (non-Error rejection)', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers();
    try {
      getOllamaHealthSpy.mockResolvedValue({
        status: 'reachable',
        url: '(test)',
        models: ['qwen3.5:4b'],
        expectedModel: 'qwen3.5:4b',
        modelPulled: true,
        resident: [],
        modelResident: false,
      });
      loadAnalyzerSpy.mockRejectedValueOnce(undefined);

      renderNoManuscript();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const loadBtn = screen.getByRole('button', { name: /load model \(analyzer\)/i });
      await act(async () => {
        fireEvent.click(loadBtn);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onUnhandled).toHaveBeenCalled();

      expect(screen.getByText(/loading analyzer/i)).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      expect(screen.queryByText(/loading analyzer/i)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

/* Regression for the user-reported "Loading analyzer…" pill that sits
   stuck while the model is already 100% resident per `ollama ps`. The
   prior derivation forced 'loading' whenever the analysis SSE was in
   'connecting' (i.e. POST in-flight, no events yet) — which on a long
   book's stage 0a is the bulk of the screen's lifetime. The pill is
   meant to track the *model* lifecycle (Ollama VRAM), not the SSE
   fetch lifecycle. */
describe('AnalysingView — analyzer pill reflects model state, not SSE state', () => {
  it('shows "Analyzer ready" when the model is resident and the SSE is still connecting', async () => {
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: ['qwen3.5:4b'],
      expectedModel: 'qwen3.5:4b',
      modelPulled: true,
      resident: ['qwen3.5:4b'],
      modelResident: true,
    });

    renderView();

    /* renderView mounts with manuscriptId set → useEffect flips conn into
       'connecting' synchronously. The probe resolves on the next tick;
       once it does, the pill must reflect the resident model rather than
       the in-flight SSE. */
    expect(await screen.findByText(/Analyzer ready/i)).toBeInTheDocument();
    expect(screen.queryByText(/Loading analyzer/i)).not.toBeInTheDocument();
  });

  it('shows "Streaming live" once SSE events start flowing, even if the probe is still stale', async () => {
    /* Default mock from beforeEach already has modelResident: true — that
       satisfies isAnalyzerReady so the analysis useEffect fires and
       capturedOpts is captured. */
    await renderViewWaitingForAnalysis();
    /* First phase event flips conn → 'streaming'. */
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.05 });
    });

    expect(await screen.findByText(/Streaming live/i)).toBeInTheDocument();
  });

  it('auto-fires the Load when the model is not resident on mount', async () => {
    /* The "implicit cold-load" path (analysis fires while the model is
       cold) no longer exists — the gate at analysing.tsx prevents the
       analysis from firing against a non-resident analyzer. Instead an
       auto-load effect kicks off handleLoadAnalyzer the moment the
       probe confirms the model isn't resident, so the user doesn't
       have to click anything to get analysis started. Verify
       loadAnalyzer fires; the pill's loading-text rendering is covered
       in ModelControlPill.test.tsx. */
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: ['qwen3.5:4b'],
      expectedModel: 'qwen3.5:4b',
      modelPulled: true,
      resident: [],
      modelResident: false,
    });

    renderView();

    await waitFor(() => expect(loadAnalyzerSpy).toHaveBeenCalled());
    /* Analysis must NOT have fired against the cold analyzer. */
    expect(capturedOpts).toBeUndefined();
  });

  it('shows "Ollama not reachable" regardless of SSE state when the daemon is down', async () => {
    getOllamaHealthSpy.mockResolvedValue({
      status: 'unreachable',
      url: '(test)',
      error: 'connect ECONNREFUSED',
    });

    renderView();

    /* Daemon-level outage outranks everything else — the user needs to know
       the analyzer can't run at all, not that the SSE is "connecting". */
    expect(await screen.findByText(/Ollama not reachable/i)).toBeInTheDocument();
    expect(screen.queryByText(/Loading analyzer/i)).not.toBeInTheDocument();
  });
});

/* Pause/Resume + per-chapter retry. These cover the user-facing controls
   added to recover from mid-book cast-detection failures (the `qwen3.5:4b`
   invalid-JSON crash on long chapters) without restarting the Node server.
   The button must be a permanent fixture during the analysing stage, and
   per-chapter Retry rows must survive page reload via book-state
   hydration. */
describe('AnalysingView — Start/Pause/Resume button cycle', () => {
  it('Start → Pause → Resume: clicking Pause aborts the SSE; clicking Resume re-fires the analysis with a fresh AbortController', async () => {
    /* Phase 1: Start. Default mock state has the analyzer resident; the
       button reads "Start analysis", the click captures the first
       AbortController via capturedOpts.signal. */
    await renderViewWaitingForAnalysis();
    const firstSignal = capturedOpts!.signal!;
    expect(firstSignal.aborted).toBe(false);

    /* Emit a phase event so conn flips to 'streaming' — the button label
       hinges on conn. */
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.05 });
    });
    expect(await screen.findByRole('button', { name: /pause analysis/i })).toBeInTheDocument();

    /* Phase 2: Pause. Click aborts the captured controller. The next
       render swaps the label to Resume. */
    const pauseBtn = screen.getByRole('button', { name: /pause analysis/i });
    await act(async () => {
      fireEvent.click(pauseBtn);
    });
    expect(firstSignal.aborted).toBe(true);
    expect(await screen.findByRole('button', { name: /resume analysis/i })).toBeInTheDocument();

    /* Phase 3: Resume. New analyseManuscript call lands with a fresh
       AbortController — the old one stays aborted. */
    capturedOpts = undefined;
    const resumeBtn = screen.getByRole('button', { name: /resume analysis/i });
    await act(async () => {
      fireEvent.click(resumeBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());
    expect(capturedOpts!.signal!.aborted).toBe(false);
    expect(capturedOpts!.signal).not.toBe(firstSignal);
  });
});

describe('AnalysingView — the book-state read is bounded and aborted (#3967)', () => {
  /* never settles on its own; rejects like fetch does when its signal aborts */
  const hung = (signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const hydrateWarns = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls.filter((c) => String(c[0]).includes('failed-chapter hydrate skipped'));

  it('(a) a read that never answers is aborted after the 15 s bound', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const signals: AbortSignal[] = [];
      getBookStateImpl = (_id, signal) => {
        signals.push(signal as AbortSignal);
        return hung(signal);
      };
      renderView('b1');
      await advance(14000);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
      expect(signals[0].aborted).toBe(false);
      await advance(1500);
      expect(signals[0].aborted).toBe(true);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('(b) unmounting aborts the read and stays silent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const signals: AbortSignal[] = [];
      getBookStateImpl = (_id, signal) => {
        signals.push(signal as AbortSignal);
        return hung(signal);
      };
      const view = renderView('b1');
      await advance(5000);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
      expect(signals[0].aborted).toBe(false);
      view.unmount();
      await advance(100);
      expect(signals[0].aborted).toBe(true);
      expect(hydrateWarns(warn)).toHaveLength(0);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('(c) a refresh aborts the previous read and leaves at most one open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const signals: AbortSignal[] = [];
      getBookStateImpl = (_id, signal) => {
        signals.push(signal as AbortSignal);
        return hung(signal);
      };
      renderView('b1');
      await advance(100);
      fireEvent.click(await screen.findByRole('button', { name: /start analysis/i }));
      await advance(100);
      act(() => {
        capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.05 });
      });
      await advance(100);
      expect(signals).toHaveLength(1);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /pause analysis/i }));
      });
      await advance(100);
      expect(signals).toHaveLength(2);
      expect(signals[0].aborted).toBe(true);
      expect(signals.filter((s) => !s.aborted)).toHaveLength(1);
      expect(hydrateWarns(warn)).toHaveLength(0);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  const answer = () =>
    Promise.resolve({
      state: { chapters: [{ id: 44, title: 'Chapter Forty-Two' }], castConfirmed: false },
      cast: null,
      analysis: { failedChapterIds: [44] },
    } as never);

  it('(d) an expired read is retried and the failed-chapter row lands; the timeout warns once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let calls = 0;
      getBookStateImpl = (_id, signal) => (++calls <= 2 ? hung(signal) : answer());
      renderView('b1');
      await advance(15_500);
      expect(calls).toBe(1);
      await advance(2_000);
      expect(calls).toBe(2);
      await advance(30_500); // the second attempt's bound is 30 s
      await advance(4_000);
      expect(calls).toBe(3);
      expect(await screen.findByText('Chapter Forty-Two')).toBeInTheDocument();
      expect(hydrateWarns(warn)).toHaveLength(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('(g) a read that takes 16 s on every attempt still lands: the bound grows per attempt', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateImpl = (_id, signal) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve(answer()), 16_000);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new DOMException('aborted', 'AbortError'));
          });
        }) as never;
      renderView('b1');
      await advance(300_000);
      expect(await screen.findByText('Chapter Forty-Two')).toBeInTheDocument();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('(f) a read that fails outright (not a timeout) warns with the reason and is not retried', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let calls = 0;
      getBookStateImpl = () => {
        calls++;
        return Promise.reject(new Error('boom'));
      };
      renderView('b1');
      await advance(100);
      expect(hydrateWarns(warn)).toHaveLength(1);
      expect(String(hydrateWarns(warn)[0].join(' '))).toContain('boom');
      await advance(60_000);
      expect(calls).toBe(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('(e) unmounting while the retry timer is pending issues no further read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let calls = 0;
      getBookStateImpl = (_id, signal) => {
        calls++;
        return hung(signal);
      };
      const view = renderView('b1');
      await advance(15_500);
      expect(calls).toBe(1);
      view.unmount();
      await advance(60_000);
      expect(calls).toBe(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('AnalysingView — failed-chapter retry', () => {
  function makeBookState(
    failedIds: number[],
    errors?: Record<string, { code: string; message: string; remediation: string; phase: 'cast' | 'attribution' }>,
  ): BookStateResponse {
    /* Minimal shape — only the fields the analysing view reads, padded
       with required BookStateJson fields so the type-check stays happy. */
    return {
      state: {
        bookId: 'b1',
        manuscriptId: 'm1',
        title: 'the Coalfall Commission',
        author: '',
        series: '',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'bonus-marlow.txt',
        castConfirmed: false,
        chapters: [
          { id: 44, title: 'Chapter Forty-Two', slug: '44-chapter-forty-two', duration: '0:00' },
          {
            id: 49,
            title: 'Chapter Forty-Seven',
            slug: '49-chapter-forty-seven',
            duration: '0:00',
          },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: '2026-05-15T00:00:00.000Z',
        updatedAt: '2026-05-15T00:00:00.000Z',
      },
      cast: null,
      manuscript: null,
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      changeLog: null,
      analysis: { failedChapterIds: failedIds, ...(errors ? { failedChapterErrors: errors } : {}) },
    };
  }

  it('hydrates the Failed-chapters panel from book-state on mount when failedChapterIds is non-empty', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44, 49]));

    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    expect(await screen.findByText('Cast detection failed on 2 chapters.')).toBeInTheDocument();
    expect(screen.getByText('Retry detects the cast again and re-attributes that chapter.')).toBeInTheDocument();
    expect(screen.getByText('Chapter Forty-Two')).toBeInTheDocument();
    expect(screen.getByText('Chapter Forty-Seven')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /retry chapter/i })).toHaveLength(2);
  });

  /* #3435 — the panel reads each row's phase: a cast row and an attribution
     row are different failures with different Retry meanings. */
  function renderPanel(bookState: BookStateResponse) {
    getBookStateImpl = () => Promise.resolve(bookState);
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    return store;
  }
  const rec = (phase: 'cast' | 'attribution', message = 'It failed.') => ({
    code: phase === 'cast' ? 'analyzer-timeout' : 'attribution-collapse',
    message,
    remediation: '',
    phase,
  });

  it('attribution rows get the attribution heading and subtext (not the cast-detection ones)', async () => {
    renderPanel(makeBookState([44, 49], { '44': rec('attribution'), '49': rec('attribution') }));
    expect(await screen.findByText('Speaker attribution failed on 2 chapters.')).toBeInTheDocument();
    expect(screen.getByText('Retry re-runs this chapter.')).toBeInTheDocument();
    expect(screen.queryByText(/Cast detection failed on/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Paused/)).not.toBeInTheDocument();
  });

  it('a single attribution row uses the singular heading', async () => {
    renderPanel(makeBookState([44], { '44': rec('attribution') }));
    expect(await screen.findByText('Speaker attribution failed on 1 chapter.')).toBeInTheDocument();
  });

  it('mixed rows get a neutral heading and a per-row step label', async () => {
    renderPanel(makeBookState([44, 49], { '44': rec('cast'), '49': rec('attribution') }));
    expect(await screen.findByText('2 chapters failed.')).toBeInTheDocument();
    expect(screen.getByText('Cast detection')).toBeInTheDocument();
    expect(screen.getByText('Speaker attribution')).toBeInTheDocument();
    expect(screen.queryByText(/Cast detection failed on/)).not.toBeInTheDocument();
  });

  it('a run that ended cast_incomplete shows the paused cast copy for cast rows', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    analyseManuscriptRejection = new AnalysisError('Phase 0 paused.', 'cast_incomplete');
    renderPanel(makeBookState([44], { '44': rec('cast') }));
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    expect(await screen.findByText('Paused — 1 chapter still needs cast detection.')).toBeInTheDocument();
    expect(
      screen.getByText('Sentence attribution starts once every chapter has a cast. Retry below; the analysis resumes on its own.'),
    ).toBeInTheDocument();
  });

  it('a refused Retry keeps its row in the same phase group (the synthesised row inherits the phase)', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    renderPanel(makeBookState([44], { '44': rec('attribution') }));
    await screen.findByText('Speaker attribution failed on 1 chapter.');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
    });
    await act(async () => {
      rejectSubset?.(new AnalysisError('A different subset re-analysis is already in progress.', 'subset_in_progress'));
    });
    expect(await screen.findByText('A different subset re-analysis is already in progress.')).toBeInTheDocument();
    expect(screen.getByText('Speaker attribution failed on 1 chapter.')).toBeInTheDocument();
  });

  it('a placeholder row (no stored record) reads as a cast row', async () => {
    renderPanel(makeBookState([44]));
    expect(await screen.findByText('Cast detection failed on 1 chapter.')).toBeInTheDocument();
  });

  it('a chapter-failed event carries its phase into the row grouping', async () => {
    renderPanel(makeBookState([44], { '44': rec('cast') }));
    await screen.findByText('Cast detection failed on 1 chapter.');
    const startBtn = screen.getByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());
    await act(async () => {
      capturedOpts!.onChapterFailed!({ chapterId: 44, message: 'Attribution broke.', code: 'analyzer-timeout', phase: 'attribution' });
    });
    expect(await screen.findByText('Speaker attribution failed on 1 chapter.')).toBeInTheDocument();
  });

  /* #3435 decision A — replaces the client pause-and-retry: the server now
     refuses a subset run while a main run is live, so Retry is disabled until
     the user pauses. */
  it('Retry is disabled with "Pause the analysis first" while the main stream is live, and enabled once paused', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());
    const mainSignal = capturedOpts!.signal!;
    await act(async () => {
      capturedOpts!.onPhase!({ phaseId: 0, progress: 0.4 });
    });
    const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
    expect(retryBtn).toBeDisabled();
    expect(screen.getAllByText('Pause the analysis first').length).toBeGreaterThan(0);
    /* A click does nothing: the main run is not aborted and no subset call fires. */
    await act(async () => {
      fireEvent.click(retryBtn);
    });
    expect(mainSignal.aborted).toBe(false);
    expect(capturedSubsetCall).toBeUndefined();

    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: /pause analysis/i })[0]);
    });
    expect(screen.getByRole('button', { name: /retry chapter/i })).not.toBeDisabled();
    expect(screen.queryByText('Pause the analysis first')).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
    });
    expect(capturedSubsetCall!.chapterIds).toEqual([44]);
  });

  it('Retry is disabled while selectMainAnalysisLive is true for a snapshot another device produced', async () => {
    /* The view's own stream is not running (the analyzer is unreachable, so it
       never opens one); only the shared snapshot says a main run is live. */
    getOllamaHealthSpy.mockResolvedValue({ status: 'unreachable', url: '(test)', error: 'down' });
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    store.dispatch(
      analysisActions.setActiveStream({
        bookId: 'b1',
        manuscriptId: 'm1',
        phaseId: 1,
        phaseLabel: 'Parsing and attribution',
        phaseProgress: 0.3,
        remainingMs: null,
        lastTickAt: Date.now(),
        state: 'running',
        kind: 'main',
      }),
    );
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
    expect(capturedOpts).toBeUndefined();
    expect(retryBtn).toBeDisabled();
    expect(screen.getAllByText('Pause the analysis first').length).toBeGreaterThan(0);
  });

  it('#3084 wave 3d review pass 5 (O) — a subset Retry phase event carries the run engine/gpu into the snapshot', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    store.dispatch(
      analysisActions.setActiveStream({
        bookId: 'b1',
        manuscriptId: 'm1',
        phaseId: 0,
        phaseLabel: 'Detecting characters',
        phaseProgress: 0.5,
        remainingMs: null,
        lastTickAt: 1,
        state: 'paused' as const,
        engine: 'openai',
        gpu: 'none',
      }),
    );
    render(
      <Provider store={store}>
        <AnalysingView manuscriptId="m1" bookId="b1" title="the Coalfall Commission" wordCount={2440} onComplete={() => {}} />
      </Provider>,
    );
    const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
    await act(async () => {
      fireEvent.click(retryBtn);
    });
    expect(capturedSubsetCall).toBeDefined();
    /* Retry installs its own snapshot; seed a card-less Gemini one so the tick has something to widen. */
    act(() => {
      store.dispatch(analysisActions.setActiveStream({ ...store.getState().analysis.activeStream!, engine: 'gemini', gpu: undefined }));
    });
    await act(async () => {
      capturedSubsetCall!.opts!.onPhase!({ phaseId: 0, progress: 0.3, analysisEngine: 'openai', analysisGpu: 'cuda:0' });
    });
    expect(store.getState().analysis.activeStream).toMatchObject({ engine: 'openai', gpu: 'cuda:0' });
  });

  /* #3435 — rewritten from "#3215 C2 — a subset_in_progress rejection does not
     re-arm the paused main run" for a Retry with main NOT running: the
     rejection restores the prior snapshot and never POSTs the main run. */
  it('#3215 C2 — a subset_in_progress rejection restores the prior snapshot and does not POST the main run', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    const prior = {
      bookId: 'b1',
      manuscriptId: 'm1',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 0.5,
      remainingMs: null,
      lastTickAt: 1,
      state: 'paused' as const,
    };
    store.dispatch(analysisActions.setActiveStream(prior));
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
    await act(async () => {
      fireEvent.click(retryBtn);
    });
    expect(capturedSubsetCall).toBeDefined();
    await act(async () => {
      rejectSubset?.(
        new AnalysisError(
          'A different subset re-analysis is already in progress for this manuscript: Chapter Forty-Seven.',
          'subset_in_progress',
        ),
      );
    });
    await screen.findByText(
      /A different subset re-analysis is already in progress for this manuscript: Chapter Forty-Seven\./i,
    );
    expect(capturedOpts).toBeUndefined();
    expect(store.getState().analysis.activeStream).toEqual(prior);
  });

  it.each([
    ['main_analysis_running', 'The analysis on this book is still stopping. Try again in a moment.'],
    ['chapters_restructuring', 'The chapters of this book are being changed. Try again in a moment.'],
    ['book_busy', 'This book is busy (rendering audio). Analysis is refused while it is rendering audio, so it was not started. Wait for the render to finish, then try again.'],
  ])(
    'a 409 %s keeps the row, shows the server message on it and restores the prior snapshot',
    async (code, message) => {
      /* Both forms (the 409 body and the late-check SSE frame) reach the view as
         the same AnalysisError (api.ts maps them alike — pinned in
         api-analysis-stream-errors.test.ts), so one rejection shape covers both:
         the view needs nothing per form. */
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      getBookStateImpl = () => Promise.resolve(makeBookState([44]));
      const store = configureStore({
        reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
      });
      const prior = {
        bookId: 'b1',
        manuscriptId: 'm1',
        phaseId: 1,
        phaseLabel: 'Parsing and attribution',
        phaseProgress: 0.5,
        remainingMs: null,
        lastTickAt: 1,
        state: 'paused' as const,
        kind: 'main' as const,
      };
      store.dispatch(analysisActions.setActiveStream(prior));
      render(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m1"
            bookId="b1"
            title="the Coalfall Commission"
            wordCount={2440}
            onComplete={() => {}}
          />
        </Provider>,
      );
      const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
      await act(async () => {
        fireEvent.click(retryBtn);
      });
      await act(async () => {
        rejectSubset?.(new AnalysisError(message, code));
      });
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.getByText('Chapter Forty-Two')).toBeInTheDocument();
      expect(store.getState().analysis.activeStream).toEqual(prior);
      expect(capturedOpts).toBeUndefined();
    },
  );

  /* #5167 — a Retry that ends normally on a run the user had paused restores
     that paused snapshot. Every other ending keeps the clear. */
  describe('#5167 — the paused snapshot after a Retry ends', () => {
    const paused: AnalysisStreamSnapshot = {
      bookId: 'b1',
      manuscriptId: 'm1',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 0.5,
      remainingMs: null,
      lastTickAt: 1,
      state: 'paused',
      kind: 'main',
    };
    const result = {
      bookId: 'b1',
      manuscriptId: 'm1',
      title: '',
      phaseTimings: [],
      characters: [],
      chapters: [],
      sentences: [],
      libraryMatches: [],
    } as AnalyseResponse;
    const noResult = async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      return new AnalysisError('Analysis stream ended without a result event.', 'stream_no_result');
    };

    async function clickRetry(
      prior: AnalysisStreamSnapshot | null,
      {
        onScreen = false,
        onComplete = () => {},
        castConfirmed = false,
      }: {
        onScreen?: boolean;
        onComplete?: (dispatch: (a: { type: string }) => void) => void;
        castConfirmed?: boolean;
      } = {},
    ) {
      getBookStateImpl = () => {
        const base = makeBookState([44]);
        return Promise.resolve({ ...base, state: { ...base.state, castConfirmed } });
      };
      const store = configureStore({
        reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
      });
      /* A `result` routes to Confirm only on this book's analysing stage. */
      if (onScreen) store.dispatch(uiActions.openBook({ id: 'b1', status: 'analysing', manuscriptId: 'm1' }));
      if (prior) store.dispatch(analysisActions.setActiveStream(prior));
      const completed = vi.fn(() => onComplete(store.dispatch));
      render(
        <Provider store={store}>
          <AnalysingView manuscriptId="m1" bookId="b1" title="the Coalfall Commission" wordCount={2440} onComplete={completed} />
        </Provider>,
      );
      const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
      await act(async () => {
        fireEvent.click(retryBtn);
      });
      /* Precondition: the Retry replaced the prior snapshot with its own. */
      expect(store.getState().analysis.activeStream).toMatchObject({ manuscriptId: 'm1', kind: 'subset', state: 'running' });
      return { store, completed };
    }

    function expectPausedScreen() {
      expect(screen.getByRole('button', { name: /resume analysis/i })).toBeInTheDocument();
      expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'paused');
      for (const chip of screen.getAllByTestId(/^phase-model-chip-/)) {
        expect(chip).not.toHaveTextContent('streaming');
      }
    }

    it('restores the paused snapshot, and the view reads paused, when the subset result lands on a cast-confirmed book', async () => {
      const { store, completed } = await clickRetry(paused, { castConfirmed: true });
      await act(async () => {
        resolveSubset?.(result);
      });
      expect.soft(store.getState().analysis.activeStream).toEqual(paused);
      expectPausedScreen();
      expect(completed).not.toHaveBeenCalled();
    });

    /* The user left for the Library mid-Retry: the view is off stage, so
       completeRun never runs, but the result still finished the book. */
    it('clears the snapshot when the result finished the book while the view was off stage', async () => {
      const { store, completed } = await clickRetry(paused);
      await act(async () => {
        resolveSubset?.(result);
      });
      expect(store.getState().analysis.activeStream).toBeNull();
      expect(completed).not.toHaveBeenCalled();
    });

    /* Only a stream that drops reaches stream_no_result now: every server gate
       exit ends with a final error frame (cast_incomplete, resume_required, the
       failed target's own code), which the next test and the halted paths cover. */
    it('restores the paused snapshot when the Retry stream drops without a result', async () => {
      const { store } = await clickRetry(paused);
      const err = await noResult();
      await act(async () => {
        rejectSubset?.(err);
      });
      expect.soft(store.getState().analysis.activeStream).toEqual(paused);
      expectPausedScreen();
    });

    /* The server's frames for a target that fails again in Phase 1 (the
       fixture's phase: 'attribution'): a chapter-failed event, then the
       rethrown error as a final error frame with the classified code
       (analysis.ts, the Phase-1 catch that records the failed chapter). The
       Phase-0 cast re-fail (the failedTargetRecord exit) ends the same way. */
    it('restores the paused snapshot when the retried chapter fails again', async () => {
      const { store } = await clickRetry(paused);
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      const err = new AnalysisError('Attribution broke.', 'analyzer-timeout');
      await act(async () => {
        capturedSubsetCall!.opts!.onChapterFailed!({ chapterId: 44, message: 'Attribution broke.', code: 'analyzer-timeout', phase: 'attribution' });
      });
      await act(async () => {
        rejectSubset?.(err);
      });
      expect(screen.getByText('Attribution broke.')).toBeInTheDocument();
      expect.soft(store.getState().analysis.activeStream).toEqual(paused);
      expectPausedScreen();
    });

    it.each<[string, AnalysisStreamSnapshot | null]>([
      ['there was no prior snapshot', null],
      ['the prior snapshot was halted', { ...paused, state: 'halted', haltCode: 'analyzer-timeout' }],
      ["the paused prior snapshot was another manuscript's", { ...paused, bookId: 'b2', manuscriptId: 'm2' }],
    ])('clears the snapshot when %s', async (_label, prior) => {
      const { store } = await clickRetry(prior);
      /* A dropped stream does not finish the book, so only the restore guards
         (paused, same manuscript) decide between restoring and clearing. */
      const err = await noResult();
      await act(async () => {
        rejectSubset?.(err);
      });
      expect(store.getState().analysis.activeStream).toBeNull();
    });

    it("leaves another book's snapshot alone when it took the slot during the Retry", async () => {
      const { store } = await clickRetry(paused);
      const other: AnalysisStreamSnapshot = { ...paused, bookId: 'b2', manuscriptId: 'm2', state: 'running' };
      act(() => {
        store.dispatch(analysisActions.setActiveStream(other));
      });
      await act(async () => {
        resolveSubset?.(result);
      });
      expect(store.getState().analysis.activeStream).toEqual(other);
    });

    it('does not restore when the subset result finished the book', async () => {
      const { store, completed } = await clickRetry(paused, { onScreen: true });
      await act(async () => {
        resolveSubset?.(result);
      });
      expect(completed).toHaveBeenCalledTimes(1);
      expect(store.getState().analysis.activeStream).toBeNull();
    });

    /* completeRun clears the snapshot before the finally runs, so the finally
       normally owns nothing. This re-seeds the slot from onComplete, which is
       what it takes to reach the completed-run guard. */
    it('does not restore on a finished book even if the slot holds this book again', async () => {
      const { store, completed } = await clickRetry(paused, {
        onScreen: true,
        onComplete: (dispatch) => {
          dispatch(analysisActions.setActiveStream({ ...paused, state: 'running', kind: 'subset' }));
        },
      });
      await act(async () => {
        resolveSubset?.(result);
      });
      expect(completed).toHaveBeenCalledTimes(1);
      expect(store.getState().analysis.activeStream).toBeNull();
    });
  });

  it("A7: a main POST refused with subset_analysis_running restores the pre-POST snapshot, so this device's Retry is not greyed out", async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    const message = 'A chapter retry is running on this book. Wait for it to finish, then resume the analysis.';
    analyseManuscriptRejection = new AnalysisError(message, 'subset_analysis_running');
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    expect(await screen.findByText(message)).toBeInTheDocument();
    /* The refusal reads on the needs-action line, not under the Start button. */
    expect(screen.getByTestId('analysis-needs-action-line')).toHaveTextContent(message);
    expect(screen.queryByTestId('analysis-start-refused')).not.toBeInTheDocument();
    /* No snapshot existed before the POST: none is left behind. */
    expect(store.getState().analysis.activeStream).toBeNull();
    expect(screen.getByRole('button', { name: /retry chapter/i })).not.toBeDisabled();
    expect(screen.queryByText('Pause the analysis first')).not.toBeInTheDocument();
  });

  it('#3400 pass 8: a main POST refused with chapters_restructuring is a quiet try-again, not a failed analysis', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    const message = 'The chapters of this book are being changed. Try again in a moment.';
    analyseManuscriptRejection = new AnalysisError(message, 'chapters_restructuring');
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    expect(await screen.findByTestId('analysis-needs-action-line')).toHaveTextContent(message);
    expect(store.getState().analysis.activeStream).toBeNull();
    expect(screen.getByRole('button', { name: /(start|resume) analysis/i })).not.toBeDisabled();
  });

  it('#3436: a main POST refused with book_busy (the book is rendering) is a quiet try-again: no halted snapshot, no Analysis failed', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    const message = 'This book is busy (rendering audio). Analysis is refused while it is rendering audio, so it was not started. Wait for the render to finish, then try again.';
    analyseManuscriptRejection = new AnalysisError(message, 'book_busy');
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    expect(await screen.findByTestId('analysis-needs-action-line')).toHaveTextContent(message);
    expect(store.getState().analysis.activeStream).toBeNull();
    expect(screen.queryByText(/^Analysis failed$/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /(start|resume) analysis/i })).not.toBeDisabled();
  });

  it('#3400 pass 8: Start analysis is disabled with the restructuring reason while the book restructures', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    store.dispatch(uiActions.setRestructuringBook('b1'));
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    expect(startBtn).toBeDisabled();
    expect(startBtn).toHaveAttribute('title', RESTRUCTURING_REASON);
    expect(await screen.findByRole('button', { name: /retry chapter/i })).toBeDisabled();
    expect(screen.getAllByText(RESTRUCTURING_REASON).length).toBeGreaterThan(0);
    // A control (another book restructuring) leaves it enabled.
    act(() => {
      store.dispatch(uiActions.clearRestructuringBook('b1'));
      store.dispatch(uiActions.setRestructuringBook('other'));
    });
    expect(screen.getByRole('button', { name: /start analysis/i })).not.toBeDisabled();
  });

  /* #3435 final review M7 — the refusal line is about the refused start; a
     later Retry (which can start, and succeed) must not leave it behind. */
  it('M7: a Retry started after a refused main start clears the refusal line', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    const message = 'A chapter retry is running on this book. Wait for it to finish, then resume the analysis.';
    analyseManuscriptRejection = new AnalysisError(message, 'subset_analysis_running');
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    expect(await screen.findByTestId('analysis-needs-action-line')).toHaveTextContent(message);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
    });
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it('C9: cold boot with a running SUBSET snapshot does not POST the main route', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    store.dispatch(
      analysisActions.setActiveStream({
        bookId: 'b1',
        manuscriptId: 'm1',
        phaseId: 1,
        phaseLabel: 'Parsing and attribution',
        phaseProgress: 0.3,
        remainingMs: null,
        lastTickAt: Date.now(),
        state: 'running',
        kind: 'subset',
        subsetChapterIds: [49],
      }),
    );
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    await screen.findByRole('button', { name: /retry chapter/i });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(capturedOpts).toBeUndefined();
  });

  it('a chapter-resolved SSE event drops the matching panel row mid-stream', async () => {
    /* Pre-fix the panel was hydrated once on mount from book-state and
       never updated, so a chapter that the main run's Phase 0a re-
       attempted successfully (cleared from cache.failedChapterIds
       server-side) kept showing as failed until the user reloaded.
       The user then clicked Retry on a row the server had already
       resolved, kicking a duplicate subset run. The server now
       broadcasts chapter-resolved on the SSE stream and this view
       drops the row in response. */
    getBookStateImpl = () => Promise.resolve(makeBookState([44, 49]));

    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    /* Hydrate the panel from book-state, then start the analysis so
       the SSE callbacks bind to the running main run. */
    await screen.findByText('Cast detection failed on 2 chapters.');
    const startBtn = screen.getByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());

    /* Server resolves chapter 44 during Phase 0a re-queue. */
    await act(async () => {
      capturedOpts!.onChapterResolved!({ chapterId: 44 });
    });

    await waitFor(() => {
      expect(screen.queryByText('Chapter Forty-Two')).not.toBeInTheDocument();
    });
    /* The unresolved row stays. */
    expect(screen.getByText('Chapter Forty-Seven')).toBeInTheDocument();
    expect(screen.getByText('Cast detection failed on 1 chapter.')).toBeInTheDocument();

    /* Resolving the last row collapses the panel entirely. */
    await act(async () => {
      capturedOpts!.onChapterResolved!({ chapterId: 49 });
    });
    await waitFor(() => {
      expect(screen.queryByText(/Cast detection failed on/)).not.toBeInTheDocument();
    });
  });

  it('clicking Retry calls runAnalysisForChapters with exactly [chapterId]; the row disappears when the subset call resolves', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));

    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    expect(capturedSubsetCall).toBeDefined();
    expect(capturedSubsetCall!.chapterIds).toEqual([44]);
    /* Button reads Retrying… while the subset promise is pending. */
    expect(screen.getByRole('button', { name: /retrying/i })).toBeInTheDocument();
    /* #3435 (C-8) — the Retry's ending re-reads book-state: the server has
       cleared the chapter by then. */
    getBookStateImpl = () => Promise.resolve(makeBookState([]));

    /* Resolve the subset call as if the server succeeded — the row drops
       out of the panel, and because that was the only failed chapter the
       whole panel disappears. */
    await act(async () => {
      resolveSubset?.({
        bookId: 'b1',
        manuscriptId: 'm1',
        title: '',
        phaseTimings: [],
        characters: [],
        chapters: [],
        sentences: [],
        libraryMatches: [],
      } as AnalyseResponse);
    });

    await waitFor(() => {
      expect(screen.queryByText(/Cast detection failed on/)).not.toBeInTheDocument();
    });
    expect(screen.queryByText('Chapter Forty-Two')).not.toBeInTheDocument();
  });

  it('#3202 — a subset_in_progress rejection surfaces the server message on the row instead of silently clearing it', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');

    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    /* No onChapterFailed event fires for this rejection — the server
       rejected the retry outright before starting a job. Without the
       #3202 branch, the generic catch would treat this as a success
       (retryReFailed stays false) and silently drop the row. */
    await act(async () => {
      rejectSubset?.(
        new AnalysisError(
          'A different subset re-analysis is already in progress for this manuscript: Chapter Forty-Seven.',
          'subset_in_progress',
        ),
      );
    });

    expect(
      await screen.findByText(
        /A different subset re-analysis is already in progress for this manuscript: Chapter Forty-Seven\./i,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Chapter Forty-Two')).toBeInTheDocument();
  });

  /* #3084 PR #3412 pass 2 — a reasoning overflow on the per-chapter Retry
     (subset route) is a FAILURE. The subset route ends with only an `error`
     frame (no chapter-failed), so the generic catch used to read it as the
     benign "ended without a result" case: row dropped, nothing dispatched,
     and .finally resumed the main run. Real slices + the real middleware, so
     the HALTED hook's toast and the run-level "How to fix" block are both
     observable. */
  describe('#3084 — Retry that fails with a real analyzer error', () => {
    const FIXES = [
      {
        label: 'Raise Gemini max output tokens (or set it back to Auto)',
        settingKey: 'analyzer.gemini.maxOutputTokens',
      },
      { label: 'Switch to a different analyzer model' },
    ];

    /* Retry clicked with no main run (the view never started one). Real slices
       + middleware so the HALTED hook's toast is observable; capturedOpts stays
       undefined unless something POSTs the main run. #3435 — replaces the
       pause-and-retry setup (`pausedMainRetry`), which decision A withdrew. */
    async function idleRetry() {
      getBookStateImpl = () => Promise.resolve(makeBookState([44]));
      const { analysisStreamMiddleware } = await import('../store/analysis-stream-middleware');
      const store = configureStore({
        reducer: {
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          account: accountSlice.reducer,
          bookMeta: bookMetaSlice.reducer,
          analysis: analysisSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        middleware: (g) => g().concat(analysisStreamMiddleware),
      });
      render(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m1"
            bookId="b1"
            title="t"
            wordCount={2440}
            onComplete={() => {}}
          />
        </Provider>,
      );
      const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
      await act(async () => {
        fireEvent.click(retryBtn);
      });
      expect(capturedSubsetCall!.chapterIds).toEqual([44]);
      expect(capturedOpts).toBeUndefined();
      return { store };
    }

    async function startRetry() {
      getBookStateImpl = () => Promise.resolve(makeBookState([44]));
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      const { analysisStreamMiddleware } = await import('../store/analysis-stream-middleware');
      const store = configureStore({
        reducer: {
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          account: accountSlice.reducer,
          bookMeta: bookMetaSlice.reducer,
          analysis: analysisSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        middleware: (g) => g().concat(analysisStreamMiddleware),
      });
      /* Real-app shape: the Layout's cold-boot scan already rehydrated this
         book's halted cast_incomplete snapshot, so the view never starts a
         main run on its own and the auto-resume effect is armed. */
      store.dispatch(
        analysisActions.setActiveStream({
          bookId: 'b1',
          manuscriptId: 'm1',
          phaseId: 0,
          phaseLabel: 'x',
          phaseProgress: 0,
          remainingMs: null,
          lastTickAt: 1,
          state: 'halted',
          haltCode: 'cast_incomplete',
          haltReason: 'paused',
        } as never),
      );
      render(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m1"
            bookId="b1"
            title="t"
            wordCount={2440}
            onComplete={() => {}}
          />
        </Provider>,
      );
      const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
      expect(capturedOpts).toBeUndefined();
      await act(async () => {
        fireEvent.click(retryBtn);
      });
      const viewReject = rejectSubset!;
      const viewOpts = capturedSubsetCall!.opts!;
      /* The view's first subset tick lets the middleware attach as a second
         subscriber on the same subset route. */
      await act(async () => {
        capturedSubsetCall!.opts!.onPhase!({ phaseId: 1, progress: 0.1 } as never);
      });
      const mwReject = rejectSubset!;
      expect(mwReject).not.toBe(viewReject);
      return { store, AnalysisError, viewReject, mwReject, viewOpts };
    }

    for (const viewFirst of [true, false]) {
      it(`overflow on Retry keeps the row, surfaces fixes once, and does not resume the main run (${viewFirst ? 'view' : 'middleware'} frame first)`, async () => {
        const { store, AnalysisError, viewReject, mwReject } = await startRetry();
        const err = () =>
          new AnalysisError(
            'The analyzer model spent its whole output budget reasoning (chapter "Chapter Forty-Two").',
            'analyzer-reasoning-overflow',
            undefined,
            undefined,
            undefined,
            'Apply one of the fixes below, then resume.',
            FIXES as never,
          );
        if (viewFirst) {
          await act(async () => viewReject(err()));
          await act(async () => mwReject(err()));
        } else {
          await act(async () => mwReject(err()));
          await act(async () => viewReject(err()));
        }
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });

        expect(screen.getByText('Chapter Forty-Two')).toBeInTheDocument();
        const toasts = store.getState().notifications.toasts;
        expect(toasts.filter((t) => t.fixes?.length)).toHaveLength(1);
        expect(screen.getAllByText(/How to fix/i).length).toBeGreaterThan(0);
        expect(store.getState().analysis.activeStream?.state).toBe('halted');
      });
    }

    /* #3435 — rewritten from "overflow on a Retry that paused a running main run
       does NOT re-POST the main run" for a Retry with main NOT running: the
       overflow keeps the row and the main run is never POSTed. */
    it('overflow on a Retry with main not running does NOT POST the main run', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      await idleRetry();
      await act(async () => {
        rejectSubset?.(
          new AnalysisError(
            'The analyzer model spent its whole output budget reasoning.',
            'analyzer-reasoning-overflow',
            undefined,
            undefined,
            undefined,
            'Apply one of the fixes below, then resume.',
            FIXES as never,
          ),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(capturedOpts).toBeUndefined();
      expect(screen.getByText('Chapter Forty-Two')).toBeInTheDocument();
    });

    /* cast_incomplete after a Retry whose chapter SUCCEEDED (chapter-resolved
       first): the row drops, and the run ends as a needs-action stop - a halted
       snapshot carrying the server's message, no red toast. #3435 — rewritten
       for a Retry with main NOT running (the old version re-POSTed the paused
       main run); nothing is POSTed now. */
    it('cast_incomplete after a successful Retry drops the row and ends needs-action (halted, no toast)', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      const { store } = await idleRetry();
      /* #3435 (C-8) — the Retry's ending re-reads book-state: the server has
         cleared the chapter by then. */
      getBookStateImpl = () => Promise.resolve(makeBookState([]));
      await act(async () => {
        capturedSubsetCall!.opts!.onChapterResolved!({ chapterId: 44 });
      });
      await act(async () => {
        rejectSubset?.(
          new AnalysisError(
            'Phase 0a covers 5 of 20 chapters — run main analysis to detect the rest before stage1 can finalise.',
            'cast_incomplete',
          ),
        );
      });
      await waitFor(() => expect(screen.queryByText('Chapter Forty-Two')).not.toBeInTheDocument());
      expect(store.getState().analysis.activeStream).toMatchObject({ state: 'halted', haltCode: 'cast_incomplete' });
      expect(store.getState().notifications.toasts).toHaveLength(0);
      expect(capturedOpts).toBeUndefined();
    });

    /* A8 - the Retry's finally used to clear the snapshot unconditionally, which
       erased the needs-action stop the catch had just recorded. */
    it('a Retry ending in a subset cast_incomplete keeps the halted snapshot; the needs-action line reads its haltReason', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      const { store } = await idleRetry();
      const reason = 'Phase 0 paused — 1 chapter still needs cast detection (Chapter Forty-Two). Retry to continue.';
      await act(async () => {
        rejectSubset?.(new AnalysisError(reason, 'cast_incomplete'));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(store.getState().analysis.activeStream).toMatchObject({
        state: 'halted',
        haltCode: 'cast_incomplete',
        haltReason: reason,
      });
      expect(screen.getByTestId('analysis-needs-action-line')).toHaveTextContent(reason);
      expect(store.getState().notifications.toasts).toHaveLength(0);
    });

    it('A8: a Retry ending in stage1_shrink_refused also keeps its halted snapshot', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      const { store } = await idleRetry();
      await act(async () => {
        rejectSubset?.(new AnalysisError('Cast finalisation would drop from 9 to 4 characters.', 'stage1_shrink_refused', undefined, 9, 4));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(store.getState().analysis.activeStream).toMatchObject({ state: 'halted', haltCode: 'stage1_shrink_refused' });
    });

    /* #6868 - the Retry sets no `error`, so the button comes from the halted snapshot. */
    it('a Retry stopped by damaged saved voices keeps its row, and the button runs that Retry again', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      const { store } = await idleRetry();
      expect(capturedSubsetCall!.opts!.analyseWithoutSavedVoices).toBeUndefined();
      await act(async () => {
        rejectSubset?.(new AnalysisError('The saved voices are damaged.', 'saved-voices-damaged'));
      });
      const button = await screen.findByRole('button', { name: 'Analyse without the saved voices' });
      expect(store.getState().analysis.activeStream).toMatchObject({ state: 'halted', haltCode: 'saved-voices-damaged' });
      expect(screen.getByText('Chapter Forty-Two')).toBeInTheDocument();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(capturedOpts).toBeUndefined(); // no main run started behind it
      capturedSubsetCall = undefined;
      await act(async () => {
        fireEvent.click(button);
      });
      expect(capturedSubsetCall).toMatchObject({ chapterIds: [44], opts: { analyseWithoutSavedVoices: true } });
      expect(screen.queryByRole('button', { name: 'Analyse without the saved voices' })).toBeNull();
      vi.restoreAllMocks();
    });

    /* #4031 (A22) - a Retry on a book whose saved analysis predates the current cache
       version stops before writing anything; the user must read why and what to do. */
    it('the analysing view shows the analysis_cache_legacy message', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      await idleRetry();
      const message =
        "This book's saved analysis is from an older version of Castwright, so its chapters can't be re-analysed one at a time. Run the full analysis again to rebuild it.";
      await act(async () => {
        rejectSubset?.(new AnalysisError(message, 'analysis_cache_legacy'));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.getByText('Chapter Forty-Two')).toBeInTheDocument();
    });

    /* #3435 - a Retry whose Phase 1 fails with a non-overflow analyzer error. The
       server sends chapter-failed (the Phase-1 catch records it), then the
       terminal `error`. The row must stay with its message, not be dropped as the
       benign "ended without a result" case. (A chapter that had NO cast on file
       is cleared in Phase 0, so chapter-resolved may still precede
       chapter-failed.) */
    it('a Phase-1 failure on Retry (chapter-resolved, chapter-failed, error analyzer-timeout) keeps the row with its message', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      await idleRetry();
      const message = 'Gemini stayed silent longer than its thinking window.';
      await act(async () => {
        capturedSubsetCall!.opts!.onChapterResolved!({ chapterId: 44 });
        capturedSubsetCall!.opts!.onChapterFailed!({
          chapterId: 44,
          message,
          code: 'analyzer-timeout',
          remediation: 'Raise the thinking idle timeout, then retry.',
          phase: 'attribution',
        });
      });
      await act(async () => {
        rejectSubset?.(new AnalysisError(message, 'analyzer-timeout'));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.getByText('Chapter Forty-Two')).toBeInTheDocument();
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.getByText('Speaker attribution failed on 1 chapter.')).toBeInTheDocument();
    });

    /* The server's gate exit used to be silent: no events, no result. The chapter
       was never resolved, so its row must stay. */
    it('a Retry that ends without a result and with no chapter-resolved keeps the row', async () => {
      const { AnalysisError, viewReject } = await startRetry();
      await act(async () =>
        viewReject(new AnalysisError('Analysis stream ended without a result event.', 'stream_no_result')),
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.getByText('Chapter Forty-Two')).toBeInTheDocument();
    });

    /* #3435 — rewritten from "stage1_shrink_refused on a Retry reaches the
       Accept-smaller-roster banner via the resumed main run": with no main run
       to resume, the non-pause half stays — the resolved row drops and nothing
       POSTs the main run. (The subset's own shrink banner is a later task.) */
    it('stage1_shrink_refused on a Retry with main not running drops the resolved row and does not POST the main run', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      await idleRetry();
      /* #3435 (C-8) — the Retry's ending re-reads book-state: the server has
         cleared the chapter by then. */
      getBookStateImpl = () => Promise.resolve(makeBookState([]));
      await act(async () => {
        capturedSubsetCall!.opts!.onChapterResolved!({ chapterId: 44 });
      });
      await act(async () => {
        rejectSubset?.(
          new AnalysisError(
            'Cast finalisation would drop from 9 to 4 characters. Confirm via allowStage1Shrink.',
            'stage1_shrink_refused',
            undefined,
            9,
            4,
          ),
        );
      });
      await waitFor(() => expect(screen.queryByText('Chapter Forty-Two')).not.toBeInTheDocument());
      expect(capturedOpts).toBeUndefined();
    });

    it('control: a Retry that resolved the chapter then ends without a result drops the row and raises nothing', async () => {
      const { store, AnalysisError, viewReject, viewOpts } = await startRetry();
      /* #3435 (C-8) — the Retry's ending re-reads book-state: the server has
         cleared the chapter by then. */
      getBookStateImpl = () => Promise.resolve(makeBookState([]));
      await act(async () => {
        viewOpts.onChapterResolved!({ chapterId: 44 });
      });
      await act(async () =>
        viewReject(new AnalysisError('Analysis stream ended without a result event.', 'stream_no_result')),
      );
      await waitFor(() => {
        expect(screen.queryByText('Chapter Forty-Two')).not.toBeInTheDocument();
      });
      expect(store.getState().notifications.toasts.filter((t) => t.fixes?.length)).toHaveLength(0);
    });
  });

  /* #3435 T6 — the book-state facts (stage1Ready, resumeRequired), the
     `resume_required` ending, castIncomplete arming and the subset shrink. */
  describe('#3435 — resume_required and the book-state facts', () => {
    const RESUME_LINE = 'Some chapters still need attribution — resume the analysis to finish the book.';
    const withFacts = (
      bs: BookStateResponse,
      facts: { stage1Ready?: boolean; resumeRequired?: boolean },
    ): BookStateResponse => ({
      ...bs,
      analysis: {
        ...bs.analysis!,
        ...(facts.stage1Ready !== undefined ? { stage1Ready: facts.stage1Ready } : {}),
        ...(facts.resumeRequired !== undefined ? { resumeRequired: facts.resumeRequired } : {}),
      },
    });
    const haltedSnapshot = (haltCode: string, kind: 'main' | 'subset' = 'subset') =>
      ({
        bookId: 'b1',
        manuscriptId: 'm1',
        phaseId: 0,
        phaseLabel: 'x',
        phaseProgress: 0,
        remainingMs: null,
        lastTickAt: 1,
        state: 'halted',
        haltCode,
        haltReason: 'Phase 0 paused — 1 chapter still needs cast detection (Chapter Forty-Two). Retry to continue.',
        kind,
        ...(kind === 'subset' ? { subsetChapterIds: [44] } : {}),
      }) as never;

    let bookState: BookStateResponse;
    let bookStateCalls = 0;
    async function mount(opts: { snapshot?: unknown; middleware?: boolean } = {}) {
      bookStateCalls = 0;
      getBookStateImpl = () => {
        bookStateCalls += 1;
        return Promise.resolve(bookState);
      };
      const { analysisStreamMiddleware } = await import('../store/analysis-stream-middleware');
      const store = configureStore({
        reducer: {
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          account: accountSlice.reducer,
          bookMeta: bookMetaSlice.reducer,
          analysis: analysisSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        middleware: (g) => (opts.middleware ? g().concat(analysisStreamMiddleware) : g()),
      });
      if (opts.snapshot) store.dispatch(analysisActions.setActiveStream(opts.snapshot as never));
      const view = render(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m1"
            bookId="b1"
            title="the Coalfall Commission"
            wordCount={2440}
            onComplete={() => {}}
          />
        </Provider>,
      );
      await waitFor(() => expect(bookStateCalls).toBeGreaterThan(0));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      return { store, view };
    }
    /* Retry the cast row `id`: the server resolves it and ends S8. */
    async function retryToS8(id: number) {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
      });
      await act(async () => {
        capturedSubsetCall!.opts!.onChapterResolved!({ chapterId: id });
        rejectSubset?.(
          new AnalysisError(
            'Cast detection for Chapter Forty-Two is done. The rest of the book still needs attribution — resume the analysis to finish.',
            'resume_required',
          ),
        );
      });
    }
    async function settle() {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
    }

    it('P-beta (view): an armed cast_incomplete run whose Retry ends resume_required POSTs the main run', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      bookState = withFacts(makeBookState([44], { '44': rec('cast') }), { stage1Ready: false });
      analyseManuscriptRejection = new AnalysisError('Phase 0 paused.', 'cast_incomplete');
      await mount();
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /start analysis/i }));
      });
      await screen.findByText('Paused — 1 chapter still needs cast detection.');
      analyseManuscriptRejection = undefined;
      capturedOpts = undefined;
      bookState = withFacts(makeBookState([]), { stage1Ready: true, resumeRequired: true });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
      });
      await act(async () => {
        capturedSubsetCall!.opts!.onChapterResolved!({ chapterId: 44 });
        rejectSubset?.(
          new AnalysisError(
            'Cast detection for Chapter Forty-Two is done. The rest of the book still needs attribution — resume the analysis to finish.',
            'resume_required',
          ),
        );
      });
      await waitFor(() => expect(capturedOpts).toBeDefined());
      await settle();
      /* The Start, then exactly one auto-resume POST, which is not aborted. */
      expect(analyseManuscriptCalls).toHaveLength(2);
      expect(analyseManuscriptCalls[1]?.aborted).toBe(false);
    });

    it('unarmed resume_required: the needs-action line, "Resume analysis", and no main POST', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      bookState = withFacts(makeBookState([44], { '44': rec('attribution') }), { stage1Ready: true });
      const { store } = await mount({ middleware: true });
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /retry chapter/i }));
      });
      const message =
        'Chapter Forty-Two re-analysed. Chapter Forty-Seven still needs attribution — resume the analysis to finish the book.';
      await act(async () => {
        rejectSubset?.(new AnalysisError(message, 'resume_required'));
      });
      await settle();
      expect(screen.getByTestId('analysis-needs-action-line')).toHaveTextContent(message);
      expect(screen.getByRole('button', { name: /resume analysis/i })).toBeInTheDocument();
      expect(capturedOpts).toBeUndefined();
      expect(store.getState().notifications.toasts).toHaveLength(0);
    });

    /* PR #3505 review — a Retry after a failed main run. The main run's red
       banner belongs to that run: a Retry supersedes it, and a Retry whose
       subset run sends `result` finished the book, so it routes to Confirm
       exactly like a main run's result. */
    const upload = (manuscriptId: string) => ({
      manuscriptId,
      title: manuscriptId,
      format: 'plaintext' as const,
      wordCount: 0,
      byteSize: 0,
      uploadedAt: new Date(0).toISOString(),
      sourceText: '',
    });
    async function mountAfterMainFailure(castConfirmed: boolean, { withManuscript = false, withGate = false } = {}) {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      const base = withFacts(makeBookState([44], { '44': rec('attribution') }), { stage1Ready: true });
      bookState = { ...base, state: { ...base.state, castConfirmed } };
      bookStateCalls = 0;
      getBookStateImpl = () => {
        bookStateCalls += 1;
        return Promise.resolve(bookState);
      };
      analyseManuscriptRejection = new AnalysisError('The analyzer timed out.', 'analyzer-timeout');
      const onComplete = vi.fn();
      const store = configureStore({
        reducer: {
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          account: accountSlice.reducer,
          bookMeta: bookMetaSlice.reducer,
          analysis: analysisSlice.reducer,
          notifications: notificationsSlice.reducer,
          ...(withManuscript ? { manuscript: manuscriptSlice.reducer, loadedBook: loadedBookSlice.reducer } : {}),
        },
        middleware: (gd) => gd().concat(...(withGate ? [castGateMiddleware] : [])),
      });
      /* The view only renders on its book's analysing stage. */
      store.dispatch(uiActions.openBook({ id: 'b1', status: 'analysing', manuscriptId: 'm1' }));
      if (withManuscript) store.dispatch(manuscriptSlice.actions.uploadComplete(upload('m1')));
      const view = render(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m1"
            bookId="b1"
            title="the Coalfall Commission"
            wordCount={2440}
            onComplete={onComplete}
          />
        </Provider>,
      );
      await waitFor(() => expect(bookStateCalls).toBeGreaterThan(0));
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /start analysis/i }));
      });
      expect(await screen.findByText('The analyzer timed out.')).toBeInTheDocument();
      analyseManuscriptRejection = undefined;
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
      });
      return { store, onComplete, view };
    }

    it('a Retry ending `result` on an unconfirmed book routes to Confirm and clears the failed main run\'s banner', async () => {
      const { store, onComplete } = await mountAfterMainFailure(false);
      expect(screen.queryByText('The analyzer timed out.')).not.toBeInTheDocument();
      bookState = { ...bookState, analysis: { ...bookState.analysis!, failedChapterIds: [] } };
      const payload = { characters: [] } as unknown as AnalyseResponse;
      await act(async () => {
        resolveSubset?.(payload);
      });
      await settle();
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledWith(payload);
      expect(screen.queryByText('The analyzer timed out.')).not.toBeInTheDocument();
      expect(store.getState().analysis.activeStream).toBeNull();
    });

    /* PR #3505 review pass 2 — a Retry result that lands after the user left
       this view must not complete it: onComplete hydrates whichever book is
       open now, and the finally's clearActiveStream would drop another book's
       analysis snapshot. */
    it('a Retry `result` arriving after unmount never completes the view or clears another book\'s snapshot', async () => {
      const { store, onComplete } = await mountAfterMainFailure(false);
      cleanup();
      /* The user left: another book is on screen now. */
      store.dispatch(uiActions.openBook({ id: 'b2', status: 'analysing', manuscriptId: 'm2' }));
      const other = {
        bookId: 'b2',
        manuscriptId: 'm2',
        engine: 'local',
        phaseId: 0,
        phaseLabel: 'Detecting characters',
        phaseProgress: 0,
        remainingMs: null,
        lastTickAt: 1,
        state: 'running' as const,
      };
      store.dispatch(analysisActions.setActiveStream(other as never));
      await act(async () => {
        resolveSubset?.({ characters: [] } as unknown as AnalyseResponse);
      });
      await settle();
      expect(onComplete).not.toHaveBeenCalled();
      expect(store.getState().analysis.activeStream?.manuscriptId).toBe('m2');
    });

    /* PR #3505 review pass 3 — completion follows what is on screen, not
       whether the instance that started the Retry is still mounted. */
    it('a Retry `result` after returning to the book through the pill (a new instance) completes it exactly once', async () => {
      const { store, onComplete } = await mountAfterMainFailure(false);
      cleanup();
      render(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m1"
            bookId="b1"
            title="the Coalfall Commission"
            wordCount={2440}
            onComplete={onComplete}
          />
        </Provider>,
      );
      await settle();
      const payload = { characters: [] } as unknown as AnalyseResponse;
      await act(async () => {
        resolveSubset?.(payload);
      });
      await settle();
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledWith(payload);
    });

    it('a Retry `result` after the same instance switched to another book never completes it or touches that book\'s snapshot', async () => {
      const { store, onComplete, view } = await mountAfterMainFailure(false);
      const other = {
        bookId: 'b2',
        manuscriptId: 'm2',
        engine: 'local',
        phaseId: 0,
        phaseLabel: 'Detecting characters',
        phaseProgress: 0,
        remainingMs: null,
        lastTickAt: 1,
        state: 'running' as const,
      };
      store.dispatch(uiActions.openBook({ id: 'b2', status: 'analysing', manuscriptId: 'm2' }));
      store.dispatch(analysisActions.setActiveStream(other as never));
      view.rerender(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m2"
            bookId="b2"
            title="Another Book"
            wordCount={1000}
            onComplete={onComplete}
          />
        </Provider>,
      );
      await settle();
      /* B's own view has written B's snapshot by now; A's Retry must leave it. */
      const bSnapshot = store.getState().analysis.activeStream;
      expect(bSnapshot?.manuscriptId).toBe('m2');
      await act(async () => {
        resolveSubset?.({ characters: [] } as unknown as AnalyseResponse);
      });
      await settle();
      expect(onComplete).not.toHaveBeenCalled();
      expect(store.getState().analysis.activeStream).toEqual(bSnapshot);
    });

    /* PR #3505 review pass 3 — the Retry's live cast updates are the only
       writer of the cast slice once the view is gone (the middleware ignores
       cast-update), and the cast slice holds whichever book is open. */
    const villain = { id: 'a-villain', name: 'Villain', role: 'Antagonist', color: 'magenta' as const };
    const hero = { id: 'b-hero', name: 'Hero', role: 'Protagonist', color: 'magenta' as const };
    it.each([
      ['main run', () => capturedOpts!.onCastUpdate!],
      ['Retry', () => capturedSubsetCall!.opts!.onCastUpdate!],
    ])("another tab's run never retargets this tab's own %s roster (R5)", async (_name, handler) => {
      const { store } = await mountAfterMainFailure(false, { withManuscript: true, withGate: true });
      /* Tab 2's run of another book is mirrored into this tab's snapshot. */
      store.dispatch(
        analysisActions.applyExternalAnalysisSnapshot({
          bookId: 'b9',
          manuscriptId: 'm9',
          phaseId: 0,
          phaseLabel: 'Detecting characters',
          phaseProgress: 0,
          remainingMs: null,
          lastTickAt: 1,
          state: 'running',
        }),
      );
      act(() => {
        handler()({ characters: [villain] as Character[] });
      });
      expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['a-villain']);
      expect(store.getState().cast.analysisEra?.b1).toBeDefined();
      expect(store.getState().cast.analysisEra?.b9).toBeUndefined();
    });

    it('a Retry cast update after another book opened never writes into that book\'s cast', async () => {
      const { store } = await mountAfterMainFailure(false, { withManuscript: true });
      cleanup();
      store.dispatch(uiActions.openBook({ id: 'b2', status: 'analysing', manuscriptId: 'm2' }));
      store.dispatch(manuscriptSlice.actions.uploadComplete(upload('m2')));
      store.dispatch(castSlice.actions.setCharacters([hero] as Character[]));
      act(() => {
        capturedSubsetCall!.opts!.onCastUpdate!({ characters: [villain] as Character[] });
      });
      expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['b-hero']);
    });

    it('control: a Retry cast update while its book is open replaces the live roster', async () => {
      const { store } = await mountAfterMainFailure(false, { withManuscript: true });
      act(() => {
        capturedSubsetCall!.opts!.onCastUpdate!({ characters: [villain] as Character[] });
      });
      expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['a-villain']);
    });

    /* The main run's own cast updates follow the same rule: the view instance
       may still be live (not yet cleaned up) while the slices already hold
       another book. */
    it('a main run cast update while the slices hold another book never writes into that book\'s cast', async () => {
      const { store } = await mountAfterMainFailure(false, { withManuscript: true });
      store.dispatch(uiActions.openBook({ id: 'b2', status: 'analysing', manuscriptId: 'm2' }));
      store.dispatch(manuscriptSlice.actions.uploadComplete(upload('m2')));
      store.dispatch(castSlice.actions.setCharacters([hero] as Character[]));
      act(() => {
        capturedOpts!.onCastUpdate!({ characters: [villain] as Character[] });
      });
      expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['b-hero']);
    });

    it('control: a main run cast update while its book is open replaces the live roster', async () => {
      const { store } = await mountAfterMainFailure(false, { withManuscript: true });
      act(() => {
        capturedOpts!.onCastUpdate!({ characters: [villain] as Character[] });
      });
      expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['a-villain']);
    });

    /* #3519 — the pair, not the stage, says where a late cast update may land:
       each step below has the stage naming one book and the pair the other. */
    it("a main run cast update lands only for the pair's book, whichever book the stage names", async () => {
      const { store } = await mountAfterMainFailure(false, { withManuscript: true });
      const read = (bookId: string, manuscriptId: string) =>
        manuscriptSlice.actions.hydrateFromBookState({
          state: { bookId, manuscriptId, title: bookId },
          sentences: [],
        } as never);
      const lateUpdate = () => {
        store.dispatch(castSlice.actions.setCharacters([hero] as Character[]));
        act(() => {
          capturedOpts!.onCastUpdate!({ characters: [villain] as Character[] });
        });
        return store.getState().cast.characters.map((c) => c.id);
      };

      /* Pair on this view's book, stage already on b2: lands. */
      store.dispatch(read('b1', 'm1'));
      store.dispatch(uiActions.openBook({ id: 'b2', status: 'analysing', manuscriptId: 'm2' }));
      expect(store.getState().loadedBook).toEqual(
        loadedPair({ bookId: 'b1', manuscriptId: 'm1' }),
      );
      expect(lateUpdate()).toEqual(['a-villain']);

      /* The reverse: stage back on this view's book, pair on b2: skipped. */
      store.dispatch(read('b2', 'm2'));
      store.dispatch(uiActions.openBook({ id: 'b1', status: 'analysing', manuscriptId: 'm1' }));
      expect(store.getState().loadedBook).toEqual(
        loadedPair({ bookId: 'b2', manuscriptId: 'm2' }),
      );
      expect(lateUpdate()).toEqual(['b-hero']);
    });

    it.each([
      ['main_analysis_running', true],
      ['subset_in_progress', true],
      ['analyzer-timeout', false],
    ])('a Retry rejecting with %s after unmount leaves another book\'s snapshot alone', async (code) => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      const { store, onComplete } = await mountAfterMainFailure(false);
      cleanup();
      const other = {
        bookId: 'b2',
        manuscriptId: 'm2',
        engine: 'local',
        phaseId: 0,
        phaseLabel: 'Detecting characters',
        phaseProgress: 0,
        remainingMs: null,
        lastTickAt: 1,
        state: 'running' as const,
      };
      store.dispatch(analysisActions.setActiveStream(other as never));
      await act(async () => {
        rejectSubset?.(new AnalysisError('refused', code));
      });
      await settle();
      expect(onComplete).not.toHaveBeenCalled();
      expect(store.getState().analysis.activeStream).toEqual(other);
    });

    it('a Retry ending resume_required after a failed main run shows only the needs-action line, not the stale banner', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      const { onComplete } = await mountAfterMainFailure(false);
      const message =
        'Chapter Forty-Two re-analysed. Chapter Forty-Seven still needs attribution — resume the analysis to finish the book.';
      await act(async () => {
        rejectSubset?.(new AnalysisError(message, 'resume_required'));
      });
      await settle();
      expect(screen.getByTestId('analysis-needs-action-line')).toHaveTextContent(message);
      expect(screen.queryByText('The analyzer timed out.')).not.toBeInTheDocument();
      expect(onComplete).not.toHaveBeenCalled();
    });

    it('control: a Retry ending `result` on a cast-confirmed book stays in place (no route to Confirm)', async () => {
      const { onComplete } = await mountAfterMainFailure(true);
      bookState = { ...bookState, analysis: { ...bookState.analysis!, failedChapterIds: [] } };
      await act(async () => {
        resolveSubset?.({ characters: [] } as unknown as AnalyseResponse);
      });
      await settle();
      expect(onComplete).not.toHaveBeenCalled();
      expect(screen.queryByText('Chapter Forty-Two')).not.toBeInTheDocument();
    });

    it('C18: a book whose book-state says resumeRequired shows the rows, "Resume analysis" and the needs-action line with no snapshot (a dropped or cleared snapshot)', async () => {
      bookState = withFacts(makeBookState([44], { '44': rec('attribution') }), {
        stage1Ready: true,
        resumeRequired: true,
      });
      const { store } = await mount();
      expect(store.getState().analysis.activeStream).toBeNull();
      expect(await screen.findByText('Chapter Forty-Two')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /resume analysis/i })).toBeInTheDocument();
      expect(screen.getByTestId('analysis-needs-action-line')).toHaveTextContent(RESUME_LINE);
    });

    it('C20: with a halted subset cast_incomplete snapshot at mount, the cast-row copy follows the latest stage1Ready', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      bookState = withFacts(makeBookState([44, 49], { '44': rec('cast'), '49': rec('cast') }), { stage1Ready: false });
      await mount({ snapshot: haltedSnapshot('cast_incomplete') });
      expect(screen.getByText('Paused — 2 chapters still need cast detection.')).toBeInTheDocument();
      /* A run ending refreshes the facts: the copy follows the new stage1Ready. */
      bookState = withFacts(makeBookState([44, 49], { '44': rec('cast'), '49': rec('cast') }), { stage1Ready: true });
      await act(async () => {
        fireEvent.click(screen.getAllByRole('button', { name: /retry chapter/i })[1]);
      });
      await act(async () => {
        rejectSubset?.(new AnalysisError('Analysis stream ended without a result event.', 'stream_no_result'));
      });
      expect(await screen.findByText('Cast detection failed on 2 chapters.')).toBeInTheDocument();
    });

    /* Review finding 1 — a mount armed from the halted snapshot (stage1Ready
       false), whose last cast row then ends S8: the Resume click is the resume,
       so exactly one main POST goes out, not one aborted and one sent. */
    for (const stage1Ready of [false, true]) {
      it(`a Resume click after a reload with a halted cast_incomplete snapshot (mount stage1Ready ${stage1Ready}) and an S8 Retry sends exactly one main POST`, async () => {
        bookState = withFacts(makeBookState([44], { '44': rec('cast') }), { stage1Ready });
        await mount({ snapshot: haltedSnapshot('cast_incomplete') });
        bookState = withFacts(makeBookState([]), { stage1Ready: true, resumeRequired: true });
        await retryToS8(44);
        await settle();
        expect(analyseManuscriptCalls).toHaveLength(0);
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: /resume analysis/i }));
        });
        await settle();
        expect(analyseManuscriptCalls).toHaveLength(1);
        expect(analyseManuscriptCalls[0]?.aborted).toBe(false);
      });
    }

    it('C-8: after S8, the refreshed stage1Ready:true does not disarm the auto-resume', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      bookState = withFacts(makeBookState([44], { '44': rec('cast') }), { stage1Ready: false });
      analyseManuscriptRejection = new AnalysisError('Phase 0 paused.', 'cast_incomplete');
      await mount();
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /start analysis/i }));
      });
      await screen.findByText('Paused — 1 chapter still needs cast detection.');
      analyseManuscriptRejection = undefined;
      capturedOpts = undefined;
      bookState = withFacts(makeBookState([]), { stage1Ready: true, resumeRequired: true });
      const callsBefore = bookStateCalls;
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
      });
      await act(async () => {
        capturedSubsetCall!.opts!.onChapterResolved!({ chapterId: 44 });
        rejectSubset?.(new AnalysisError('Cast detection for Chapter Forty-Two is done.', 'resume_required'));
      });
      await waitFor(() => expect(bookStateCalls).toBeGreaterThan(callsBefore));
      await waitFor(() => expect(capturedOpts).toBeDefined());
    });

    it('C-8: a refresh never arms the auto-resume — after one says stage1 is absent, an S8 Retry starts no main run and Resume sends exactly one', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      bookState = withFacts(makeBookState([44, 49], { '44': rec('cast'), '49': rec('cast') }), { stage1Ready: true });
      await mount({ snapshot: haltedSnapshot('cast_incomplete') });
      /* A later refresh says stage1 is absent (chapter 49 resolved, 44 still
         failing), with the halted snapshot still there. */
      bookState = withFacts(makeBookState([44], { '44': rec('cast') }), { stage1Ready: false });
      const callsBefore = bookStateCalls;
      await act(async () => {
        fireEvent.click(screen.getAllByRole('button', { name: /retry chapter/i })[1]);
      });
      await act(async () => {
        capturedSubsetCall!.opts!.onChapterResolved!({ chapterId: 49 });
        rejectSubset?.(new AnalysisError('Phase 0 paused.', 'cast_incomplete'));
      });
      await waitFor(() => expect(bookStateCalls).toBeGreaterThan(callsBefore));
      bookState = withFacts(makeBookState([]), { stage1Ready: true, resumeRequired: true });
      await retryToS8(44);
      await settle();
      expect(analyseManuscriptCalls).toHaveLength(0);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /resume analysis/i }));
      });
      await settle();
      expect(analyseManuscriptCalls).toHaveLength(1);
    });

    it('C-8: a Pause re-reads the facts — an attribution row gets its Retry once the paused run has written stage1', async () => {
      bookState = withFacts(makeBookState([49], { '49': rec('attribution') }), { stage1Ready: false });
      await mount();
      expect(await screen.findByText('Attributed when you resume the analysis.')).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /start analysis/i }));
      });
      await waitFor(() => expect(capturedOpts).toBeDefined());
      /* The run finalised the roster before the user paused it. */
      bookState = withFacts(makeBookState([49], { '49': rec('attribution') }), { stage1Ready: true });
      await act(async () => {
        fireEvent.click(screen.getAllByRole('button', { name: /pause analysis/i })[0]);
      });
      expect(await screen.findByRole('button', { name: /retry chapter/i })).not.toBeDisabled();
      expect(screen.queryByText('Attributed when you resume the analysis.')).not.toBeInTheDocument();
    });

    /* #3435 final review M4 — a refresh (not the mount hydrate) is the server's
       current view of the rows: a row it no longer reports drops, and a row
       it still reports takes the server's phase. */
    async function startThenPause(next: BookStateResponse) {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /start analysis/i }));
      });
      await waitFor(() => expect(capturedOpts).toBeDefined());
      bookState = next;
      const callsBefore = bookStateCalls;
      await act(async () => {
        fireEvent.click(screen.getAllByRole('button', { name: /pause analysis/i })[0]);
      });
      await waitFor(() => expect(bookStateCalls).toBeGreaterThan(callsBefore));
      await settle();
    }

    it('M4: a refresh that reports no failed chapters drops the rows', async () => {
      bookState = withFacts(makeBookState([49], { '49': rec('attribution') }), { stage1Ready: false });
      await mount();
      expect(await screen.findByText('Chapter Forty-Seven')).toBeInTheDocument();
      await startThenPause(withFacts(makeBookState([]), { stage1Ready: true }));
      expect(screen.queryByText('Chapter Forty-Seven')).not.toBeInTheDocument();
    });

    it('M4: a refresh drops a row the server no longer reports and keeps the one it does', async () => {
      bookState = withFacts(makeBookState([44, 49], { '44': rec('attribution'), '49': rec('attribution') }), {
        stage1Ready: false,
      });
      await mount();
      expect(await screen.findByText('Chapter Forty-Two')).toBeInTheDocument();
      await startThenPause(withFacts(makeBookState([49], { '49': rec('attribution') }), { stage1Ready: false }));
      expect(screen.queryByText('Chapter Forty-Two')).not.toBeInTheDocument();
      expect(screen.getByText('Chapter Forty-Seven')).toBeInTheDocument();
    });

    it('M4: a refresh gives a kept row the server phase; with no server record it keeps the row message', async () => {
      bookState = withFacts(makeBookState([44, 49], { '44': rec('attribution'), '49': rec('attribution', 'Kept message.') }), {
        stage1Ready: false,
      });
      await mount();
      expect(await screen.findByText('Speaker attribution failed on 2 chapters.')).toBeInTheDocument();
      const next = withFacts(makeBookState([44, 49], { '44': rec('cast') }), { stage1Ready: false });
      await startThenPause(next);
      /* Mixed: chapter 44 took the server's cast phase. */
      expect(screen.getByText('2 chapters failed.')).toBeInTheDocument();
      expect(screen.getByText('Kept message.')).toBeInTheDocument();
    });

    it('A8: a Retry ending resume_required keeps the halted snapshot; the needs-action line reads its haltReason', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      bookState = withFacts(makeBookState([44], { '44': rec('attribution') }), { stage1Ready: true });
      const { store } = await mount({ middleware: true });
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /retry chapter/i }));
      });
      const reason = 'Chapter Forty-Two re-analysed. Chapter Forty-Seven still needs attribution — resume the analysis to finish the book.';
      await act(async () => {
        rejectSubset?.(new AnalysisError(reason, 'resume_required'));
      });
      await settle();
      expect(store.getState().analysis.activeStream).toMatchObject({
        state: 'halted',
        haltCode: 'resume_required',
        haltReason: reason,
      });
      expect(screen.getByTestId('analysis-needs-action-line')).toHaveTextContent(reason);
    });

    it('A10: with stage1Ready false, an attribution row has no Retry and reads "Attributed when you resume the analysis."; a cast row keeps Retry', async () => {
      bookState = withFacts(makeBookState([44, 49], { '44': rec('cast'), '49': rec('attribution') }), {
        stage1Ready: false,
      });
      await mount();
      expect(await screen.findByText('Attributed when you resume the analysis.')).toBeInTheDocument();
      const buttons = screen.getAllByRole('button', { name: /retry chapter/i });
      expect(buttons).toHaveLength(1);
      expect(buttons[0].closest('li')).toHaveTextContent('Chapter Forty-Two');
    });

    it('A10: attribution rows while stage1 is absent get the resume subtext', async () => {
      bookState = withFacts(makeBookState([49], { '49': rec('attribution') }), { stage1Ready: false });
      await mount();
      expect(await screen.findByText('Speaker attribution failed on 1 chapter.')).toBeInTheDocument();
      expect(
        screen.getByText(
          "Cast detection hasn't finished for the whole book, so these chapters are attributed when you resume the analysis.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /retry chapter/i })).not.toBeInTheDocument();
    });

    it('a reload with stage1 absent shows the paused cast copy (no run this session)', async () => {
      bookState = withFacts(makeBookState([44], { '44': rec('cast') }), { stage1Ready: false });
      await mount();
      expect(await screen.findByText('Paused — 1 chapter still needs cast detection.')).toBeInTheDocument();
    });

    it('Analysing subset shrink: Accept re-runs the subset with allowStage1Shrink', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      bookState = withFacts(makeBookState([44], { '44': rec('cast') }), { stage1Ready: true });
      await mount();
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /retry chapter/i }));
      });
      await act(async () => {
        rejectSubset?.(new AnalysisError('Cast finalisation would drop from 9 to 4 characters.', 'stage1_shrink_refused', undefined, 9, 4));
      });
      expect(await screen.findByTestId('stage1-shrink-refused-banner')).toBeInTheDocument();
      capturedSubsetCall = undefined;
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /accept smaller roster/i }));
      });
      expect(capturedSubsetCall!.chapterIds).toEqual([44]);
      expect(capturedSubsetCall!.opts!.allowStage1Shrink).toBe(true);
      expect(capturedOpts).toBeUndefined();
    });

    it('Analysing subset shrink: main re-entry does not clear a subset shrink banner', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      bookState = withFacts(makeBookState([44], { '44': rec('cast') }), { stage1Ready: true });
      await mount();
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /retry chapter/i }));
      });
      await act(async () => {
        rejectSubset?.(new AnalysisError('Cast finalisation would drop from 9 to 4 characters.', 'stage1_shrink_refused', undefined, 9, 4));
      });
      expect(await screen.findByTestId('stage1-shrink-refused-banner')).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /resume analysis|start analysis/i }));
      });
      await waitFor(() => expect(capturedOpts).toBeDefined());
      expect(screen.getByTestId('stage1-shrink-refused-banner')).toBeInTheDocument();
    });

    /* #3435 final review M6 — the kept banner's Accept starts a subset run,
       which the server refuses beside a live main run: it is disabled with
       the same "Pause the analysis first" treatment as Retry. */
    it('Analysing subset shrink: the kept banner’s Accept is disabled while main is live', async () => {
      const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
      bookState = withFacts(makeBookState([44], { '44': rec('cast') }), { stage1Ready: true });
      await mount();
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /retry chapter/i }));
      });
      await act(async () => {
        rejectSubset?.(new AnalysisError('Cast finalisation would drop from 9 to 4 characters.', 'stage1_shrink_refused', undefined, 9, 4));
      });
      const accept = await screen.findByRole('button', { name: /accept smaller roster/i });
      expect(accept).not.toBeDisabled();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /resume analysis|start analysis/i }));
      });
      await waitFor(() => expect(capturedOpts).toBeDefined());
      const blocked = screen.getByRole('button', { name: /accept smaller roster/i });
      expect(blocked).toBeDisabled();
      expect(blocked).toHaveAttribute('title', 'Pause the analysis first');
      capturedSubsetCall = undefined;
      fireEvent.click(blocked);
      expect(capturedSubsetCall).toBeUndefined();
    });
  });

  /* The per-chapter Retry streams through its own onPhase (handleRetryChapter),
     which must record the server's `model` exactly as the main stream does —
     otherwise a Retry on Gemma shows the local default again (#4916 via Retry). */
  it('a per-chapter Retry stream\'s phase event names the server model on both chip copies', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    /* Retry is gated on the main run: start it, then pause it. */
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());
    await act(async () => {
      capturedOpts!.onPhase!({ phaseId: 0, progress: 0.4 });
    });
    await screen.findByRole('button', { name: /retry chapter/i });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: /pause analysis/i })[0]);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
    });
    expect(capturedSubsetCall).toBeDefined();
    act(() => {
      capturedSubsetCall!.opts!.onPhase!({
        phaseId: 0,
        progress: 0.1,
        model: 'gemma-4-26b-a4b-it',
      });
    });
    const chips = screen.getAllByTestId('phase-model-chip-0');
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      expect(chip.textContent).toContain('Gemma 4 26B');
      expect(chip.textContent).not.toContain('Qwen3.5 4B');
    }
  });

  /* #4916 owner decision (b): while a Retry stream is live the sticky bar
     tracks the Retry's OWN phase + model, not the main run's frontier; the
     main run's cards and per-phase models are not reset by the Retry. */
  describe('sticky bar during a per-chapter Retry', () => {
    const renderPausedAtPhase1 = async () => {
      getBookStateImpl = () => Promise.resolve(makeBookState([44]));
      const store = configureStore({
        reducer: {
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          analysis: analysisSlice.reducer,
          account: accountSlice.reducer,
          bookMeta: bookMetaSlice.reducer,
        },
      });
      render(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m1"
            bookId="b1"
            title="the Coalfall Commission"
            wordCount={2440}
            onComplete={() => {}}
          />
        </Provider>,
      );
      const startBtn = await screen.findByRole('button', { name: /start analysis/i });
      await act(async () => {
        fireEvent.click(startBtn);
      });
      await waitFor(() => expect(capturedOpts).toBeDefined());
      await act(async () => {
        capturedOpts!.onPhase!({ phaseId: 0, progress: 1, model: 'qwen3.5:4b' });
        capturedOpts!.onPhase!({ phaseId: 1, progress: 0.3, model: 'gemini-3.1-flash-lite' });
      });
      await screen.findByRole('button', { name: /retry chapter/i });
      await act(async () => {
        fireEvent.click(screen.getAllByRole('button', { name: /pause analysis/i })[0]);
      });
    };

    it('shows the Retry\'s phase and model, and leaves the main run\'s phase-1 card alone', async () => {
      await renderPausedAtPhase1();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
      });
      act(() => {
        capturedSubsetCall!.opts!.onPhase!({
          phaseId: 0,
          progress: 0.1,
          model: 'gemma-4-26b-a4b-it',
        });
      });
      const bar = screen.getByTestId('sticky-analysis-bar');
      expect(within(bar).getByTestId('sticky-phase-chip').textContent).toMatch(/^Phase 0\b/);
      expect(within(bar).getByTestId('phase-model-chip-0').textContent).toContain('Gemma 4 26B');
      expect(within(bar).queryByTestId('phase-model-chip-1')).toBeNull();
      /* The main run's phase-1 card still names its own model. */
      expect(screen.getByTestId('phase-model-chip-1').textContent).toContain('Gemini 3.1 Flash Lite');
    });

    /* The phase card's chip is the copy that is NOT inside the sticky bar. */
    const cardChipText = (phaseId: number) => {
      const bar = screen.queryByTestId('sticky-analysis-bar');
      const card = screen
        .getAllByTestId(`phase-model-chip-${phaseId}`)
        .find((el) => !bar?.contains(el));
      return card!.textContent ?? '';
    };

    it('A: a finished phase-0 card keeps the main run\'s model before, during and after a Retry', async () => {
      await renderPausedAtPhase1();
      expect(cardChipText(0)).toContain('Qwen3.5 4B');
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
      });
      act(() => {
        capturedSubsetCall!.opts!.onPhase!({
          phaseId: 0,
          progress: 0.1,
          model: 'gemma-4-26b-a4b-it',
        });
      });
      expect(cardChipText(0)).toContain('Qwen3.5 4B');
      expect(cardChipText(0)).not.toContain('Gemma');
      await act(async () => {
        resolveSubset!({ characters: [], phases: [] } as never);
      });
      await screen.findByRole('button', { name: /resume analysis|start analysis/i });
      expect(cardChipText(0)).toContain('Qwen3.5 4B');
      expect(cardChipText(0)).not.toContain('Gemma');
    });

    it('B: an active phase-0 card names the Retry\'s model only while the Retry streams', async () => {
      getBookStateImpl = () => Promise.resolve(makeBookState([44]));
      const store = configureStore({
        reducer: {
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          analysis: analysisSlice.reducer,
          account: accountSlice.reducer,
          bookMeta: bookMetaSlice.reducer,
        },
      });
      render(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m1"
            bookId="b1"
            title="the Coalfall Commission"
            wordCount={2440}
            onComplete={() => {}}
          />
        </Provider>,
      );
      const startBtn = await screen.findByRole('button', { name: /start analysis/i });
      await act(async () => {
        fireEvent.click(startBtn);
      });
      await waitFor(() => expect(capturedOpts).toBeDefined());
      await act(async () => {
        capturedOpts!.onPhase!({ phaseId: 0, progress: 0.6, model: 'gemini-3.1-flash-lite' });
      });
      await screen.findByRole('button', { name: /retry chapter/i });
      await act(async () => {
        fireEvent.click(screen.getAllByRole('button', { name: /pause analysis/i })[0]);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
      });
      act(() => {
        capturedSubsetCall!.opts!.onPhase!({
          phaseId: 0,
          progress: 0.1,
          model: 'gemma-4-26b-a4b-it',
        });
      });
      expect(cardChipText(0)).toContain('Gemma 4 26B');
      await act(async () => {
        resolveSubset!({ characters: [], phases: [] } as never);
      });
      await screen.findByRole('button', { name: /resume analysis|start analysis/i });
      expect(cardChipText(0)).toContain('Gemini 3.1 Flash Lite');
      expect(cardChipText(0)).not.toContain('Gemma');
    });

    it('returns to the main run\'s state once the Retry ends', async () => {
      await renderPausedAtPhase1();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
      });
      act(() => {
        capturedSubsetCall!.opts!.onPhase!({
          phaseId: 0,
          progress: 0.1,
          model: 'gemma-4-26b-a4b-it',
        });
      });
      await act(async () => {
        resolveSubset!({ characters: [], phases: [] } as never);
      });
      const resumeBtn = await screen.findByRole('button', { name: /resume analysis|start analysis/i });
      await act(async () => {
        fireEvent.click(resumeBtn);
      });
      await waitFor(() => expect(capturedOpts).toBeDefined());
      act(() => {
        capturedOpts!.onPhase!({ phaseId: 0, progress: 0.2, model: 'qwen3.5:4b' });
      });
      const bar = screen.getByTestId('sticky-analysis-bar');
      expect(within(bar).getByTestId('phase-model-chip-0').textContent).toContain('Qwen3.5 4B');
      expect(within(bar).getByTestId('phase-model-chip-0').textContent).not.toContain('Gemma');
    });

    /* #5156: the Retry's model must not reach a main-run card the main run has not reported. */
    it('after a Retry ends, a resumed main run never shows the Retry model on a card it has not reported', async () => {
      await renderPausedAtPhase1();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /retry chapter/i }));
      });
      act(() => {
        capturedSubsetCall!.opts!.onPhase!({ phaseId: 0, progress: 1, model: 'gemma-4-26b-a4b-it' });
        capturedSubsetCall!.opts!.onPhase!({ phaseId: 1, progress: 0.1, model: 'gemma-4-26b-a4b-it' });
      });
      expect(cardChipText(1)).toContain('Gemma 4 26B');
      await act(async () => {
        resolveSubset!({ characters: [], phases: [] } as never);
      });
      const resumeBtn = await screen.findByRole('button', { name: /resume analysis|start analysis/i });
      capturedOpts = undefined;
      await act(async () => {
        fireEvent.click(resumeBtn);
      });
      await waitFor(() => expect(capturedOpts).toBeDefined());
      act(() => {
        capturedOpts!.onPhase!({ phaseId: 0, progress: 0.2, model: 'qwen3.5:4b' });
      });
      expect(cardChipText(1)).not.toContain('Gemma');
      expect(cardChipText(1)).toContain('Starting');
    });
  });

  /* #5156 owner ruling (b) — while a per-chapter Retry is live, a FINISHED card
     names the main run's model if this view holds it, else the Retry's own last
     model for that phase (its events + a joined subset run's replayed
     `phaseModels`), else "Model not reported" — never "Starting…". The preloaded
     snapshot is what a reload / navigate-back leaves: the view holds no main-run
     model for phase 0. */
  describe('AnalysingView — a finished card during a Retry never reads "Starting…" (#5156)', () => {
    async function renderPausedWithNoMainModel() {
      getBookStateImpl = () => Promise.resolve(makeBookState([44]));
      const store = configureStore({
        reducer: {
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          analysis: analysisSlice.reducer,
          account: accountSlice.reducer,
          bookMeta: bookMetaSlice.reducer,
        },
        preloadedState: {
          analysis: {
            activeStream: {
              bookId: 'b1',
              manuscriptId: 'm1',
              bookTitle: 'the Coalfall Commission',
              engine: 'gemini' as const,
              phaseId: 1,
              phaseLabel: 'Attributing speakers',
              phaseProgress: 0.3,
              remainingMs: null,
              lastTickAt: Date.now() - 2_000,
              state: 'paused' as const,
              model: 'qwen3.5:4b',
              modelPhaseId: 1,
            },
          },
        },
      });
      render(
        <Provider store={store}>
          <AnalysingView manuscriptId="m1" bookId="b1" title="the Coalfall Commission" wordCount={2440} onComplete={() => {}} />
        </Provider>,
      );
      const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
      await act(async () => {
        fireEvent.click(retryBtn);
      });
      expect(capturedSubsetCall).toBeDefined();
    }
    const cardChip = (phaseId: number) => getPhaseCardChip(phaseId);

    it('R1: a fresh Retry that moves to phase 1 names its own phase-0 model on the finished card', async () => {
      await renderPausedWithNoMainModel();
      act(() => {
        capturedSubsetCall!.opts!.onPhase!({ phaseId: 0, progress: 1, model: 'gemma-4-26b-a4b-it' });
        capturedSubsetCall!.opts!.onPhase!({ phaseId: 1, progress: 0.1, model: 'gemma-4-26b-a4b-it' });
      });
      expect(cardChip(0)).toHaveAttribute('data-phase-state', 'done');
      expect(cardChip(0).textContent).toContain('Gemma 4 26B');
      expect(cardChip(0).textContent).not.toContain('Starting');
    });

    it('R1b: a finished card the Retry reported no model for reads "Model not reported"', async () => {
      await renderPausedWithNoMainModel();
      act(() => {
        capturedSubsetCall!.opts!.onPhase!({ phaseId: 0, progress: 1 });
        capturedSubsetCall!.opts!.onPhase!({ phaseId: 1, progress: 0.1, model: 'gemma-4-26b-a4b-it' });
      });
      expect(cardChip(0)).toHaveAttribute('data-phase-state', 'done');
      expect(cardChip(0).textContent).toContain('Model not reported');
      expect(cardChip(0).textContent).not.toContain('Starting');
    });

    it('R2: a Retry joining a running subset run names the replayed phase-0 model on the finished card', async () => {
      await renderPausedWithNoMainModel();
      act(() => {
        capturedSubsetCall!.opts!.onPhase!({
          phaseId: 1,
          progress: 0.4,
          model: 'gemma-4-26b-a4b-it',
          phaseModels: { 0: 'gemini-3.1-flash-lite', 1: 'gemma-4-26b-a4b-it' },
        });
      });
      expect(cardChip(0)).toHaveAttribute('data-phase-state', 'done');
      expect(cardChip(0).textContent).toContain('Gemini 3.1 Flash Lite');
      expect(cardChip(0).textContent).not.toContain('Starting');
    });

    it('R3: during a Retry the live and pending cards with no model still read "Starting…"', async () => {
      await renderPausedWithNoMainModel();
      expect(cardChip(0).textContent).toContain('Starting');
      expect(cardChip(1).textContent).toContain('Starting');
      act(() => {
        capturedSubsetCall!.opts!.onPhase!({ phaseId: 0, progress: 0.3 });
      });
      expect(cardChip(0).textContent).toContain('Starting');
      expect(cardChip(1).textContent).toContain('Starting');
    });
  });

  /* #5156 — with a per-run pick and no server-reported model, a live run
     names neither the pick nor the default, and both copies agree. */
  it('sticky bar and card chips both read "Starting…" while a live phase has no reported model', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());
    act(() => {
      store.dispatch(
        uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 0, modelId: 'gemma-4-26b-a4b-it' }),
      );
      capturedOpts!.onPhase!({ phaseId: 0, progress: 0.05 });
    });
    const chips = screen.getAllByTestId('phase-model-chip-0');
    expect(chips).toHaveLength(2);
    expect(chips[0].textContent).toContain('Starting…');
    expect(chips[0].textContent).not.toContain('Gemma 4 26B');
    expect(chips[0].textContent).toBe(chips[1].textContent);
  });

  it('a rejoined live run names the model of each phase it already passed, not "Starting…"', async () => {
    getBookStateImpl = () => Promise.resolve(makeBookState([44]));
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());
    /* The server's catch-up replay: the frontier phase event, carrying the earlier phases' models. */
    act(() => {
      capturedOpts!.onPhase!({
        phaseId: 1,
        progress: 0.4,
        model: 'gemini-3.1-flash-lite',
        phaseModels: { 0: 'qwen3.5:4b', 1: 'gemini-3.1-flash-lite' },
      });
    });
    const done = screen.getAllByTestId('phase-model-chip-0')[0];
    expect(done.textContent).not.toContain('Starting…');
    expect(done.textContent).toContain('Qwen');
    /* A model this view received itself is not overwritten by a later replayed map. */
    act(() => {
      capturedOpts!.onPhase!({ phaseId: 1, progress: 0.5, model: 'gemini-3.1-flash-lite', phaseModels: { 0: 'other-model' } });
    });
    expect(screen.getAllByTestId('phase-model-chip-0')[0].textContent).toContain('Qwen');
  });
});

/* Mid-run recovery surface. With interim cast.json writes landing mid-run
   (the Phase 0b plan snapshot, see server/src/routes/analysis.ts
   snapshotPlannedRoster; before plan 291 they landed on every Phase 0a
   chapter), the layout's getBookState hydration now pre-populates the
   cast slice on book open — so a re-opened book mid-run shows the cast
   that was found so far without waiting for the SSE to replay. The
   analysing view's contract is "render whatever is in the cast slice on
   mount", which this test pins down. */
describe('AnalysingView — pre-hydrated cast preview on mount', () => {
  const makeChar = (id: string, name: string): Character => ({
    id,
    name,
    role: 'role',
    color: id,
    voiceState: 'generated',
  });

  it('renders the cast preview from a pre-hydrated cast slice before any SSE event fires', () => {
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    /* Simulate the layout's getBookState → setCharacters hydration that
       runs ahead of the analysing route mounting. With cast.json now
       written incrementally on the server, this slice can land
       non-empty even when the user just re-opened a mid-run book. */
    store.dispatch(
      castSlice.actions.setCharacters([
        makeChar('narrator', 'Narrator'),
        makeChar('wren', 'Wren'),
        makeChar('marlow', 'Marlow'),
      ]),
    );

    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    /* Chips render immediately — no Start click, no cast-update SSE event. */
    expect(screen.getByText(/Cast so far · 3 characters/)).toBeInTheDocument();
    expect(screen.getByText('Narrator')).toBeInTheDocument();
    expect(screen.getByText('Wren')).toBeInTheDocument();
    expect(screen.getByText('Marlow')).toBeInTheDocument();
  });
});

describe('AnalysingView — dropped-quotes panel', () => {
  function renderWithBookId() {
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    return render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
  }

  /* getBookState needs SOME impl so the failed-chapter hydration effect
     doesn't reject loudly — return an empty BookStateResponse. The
     book-state hydration isn't what these tests exercise. */
  function setEmptyBookState() {
    getBookStateImpl = () =>
      Promise.resolve({
        state: {
          bookId: 'b1',
          manuscriptId: 'm1',
          title: '',
          author: '',
          series: '',
          seriesPosition: null,
          isStandalone: true,
          manuscriptFile: '',
          castConfirmed: false,
          chapters: [],
          coverGradient: ['#000', '#fff'],
          createdAt: '2026-05-15T00:00:00.000Z',
          updatedAt: '2026-05-15T00:00:00.000Z',
        },
        cast: null,
        manuscript: null,
        manuscriptEdits: null,
        revisions: null,
        completedSlugs: [],
        changeLog: null,
        analysis: { failedChapterIds: [] },
      } as BookStateResponse);
  }

  it('renders nothing when the endpoint returns an empty envelope', async () => {
    setEmptyBookState();
    getDroppedQuotesImpl = () => Promise.resolve({ manuscriptId: 'm1', batches: [] });
    renderWithBookId();

    /* Wait for any rendering settled — the panel must not appear. */
    await waitFor(() => expect(screen.queryByText(/verifier dropped/i)).not.toBeInTheDocument());
  });

  it('renders the latest batch grouped by character with the drop reason rendered', async () => {
    setEmptyBookState();
    getDroppedQuotesImpl = () =>
      Promise.resolve({
        manuscriptId: 'm1',
        batches: [
          {
            recordedAt: '2026-05-15T10:00:00.000Z',
            route: 'analysis-stream',
            totalDropped: 3,
            affectedCharacters: 2,
            entries: [
              {
                characterId: 'wren',
                characterName: 'Wren',
                quote: 'fabricated 1',
                truncated: false,
                reason: 'not_in_source',
              },
              {
                characterId: 'wren',
                characterName: 'Wren',
                quote: 'fabricated 2',
                truncated: false,
                reason: 'not_in_source',
              },
              {
                characterId: 'marlow',
                characterName: 'Marlow',
                quote: '   ',
                truncated: false,
                reason: 'empty_after_normalisation',
              },
            ],
          },
        ],
      });
    renderWithBookId();

    /* Header reports the totals. */
    expect(
      await screen.findByText(/Verifier dropped 3 quotes across 2 characters/),
    ).toBeInTheDocument();
    /* Both character groups render. */
    expect(screen.getByText('Wren')).toBeInTheDocument();
    expect(screen.getByText('Marlow')).toBeInTheDocument();
    /* Quotes themselves appear (with quote marks rendered around them). */
    expect(screen.getByText(/fabricated 1/)).toBeInTheDocument();
    expect(screen.getByText(/fabricated 2/)).toBeInTheDocument();
    /* Reason rendered for the empty-after-normalisation branch. */
    expect(screen.getByText('empty after normalisation')).toBeInTheDocument();
  });

  it('shows the [truncated] marker for entries truncated server-side', async () => {
    setEmptyBookState();
    getDroppedQuotesImpl = () =>
      Promise.resolve({
        manuscriptId: 'm1',
        batches: [
          {
            recordedAt: '2026-05-15T10:00:00.000Z',
            route: 'analysis-stream',
            totalDropped: 1,
            affectedCharacters: 1,
            entries: [
              {
                characterId: 'verbose',
                characterName: 'Verbose',
                quote: 'this was originally much longer',
                truncated: true,
                reason: 'not_in_source',
              },
            ],
          },
        ],
      });
    renderWithBookId();
    expect(await screen.findByText(/\[truncated\]/)).toBeInTheDocument();
  });

  it('renders only the latest batch when multiple batches exist', async () => {
    setEmptyBookState();
    getDroppedQuotesImpl = () =>
      Promise.resolve({
        manuscriptId: 'm1',
        batches: [
          {
            recordedAt: '2026-05-15T09:00:00.000Z',
            route: 'analysis-stream',
            totalDropped: 1,
            affectedCharacters: 1,
            entries: [
              {
                characterId: 'a',
                characterName: 'OldOne',
                quote: 'old fabrication',
                truncated: false,
                reason: 'not_in_source',
              },
            ],
          },
          {
            recordedAt: '2026-05-15T10:00:00.000Z',
            route: 'analysis-chapters',
            totalDropped: 1,
            affectedCharacters: 1,
            entries: [
              {
                characterId: 'b',
                characterName: 'NewOne',
                quote: 'recent fabrication',
                truncated: false,
                reason: 'not_in_source',
              },
            ],
          },
        ],
      });
    renderWithBookId();
    expect(await screen.findByText('NewOne')).toBeInTheDocument();
    expect(screen.queryByText('OldOne')).not.toBeInTheDocument();
    expect(screen.queryByText(/old fabrication/)).not.toBeInTheDocument();
  });
});

describe('AnalysingView — stage1 shrink-refused banner', () => {
  it('renders the banner with prev/next counts when the server emits stage1_shrink_refused', async () => {
    /* Pre-arm the analyse mock to reject with the exact AnalysisError
       shape the route emits on a refused shrink. The view's catch block
       handles this code specifically — not a red error banner, but the
       yellow shrink-refused card with the prev/next counts and the
       "Accept smaller roster" button. */
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    analyseManuscriptRejection = new AnalysisError(
      'Cast finalisation would drop from 6 to 1 characters.',
      'stage1_shrink_refused',
      undefined,
      6,
      1,
    );
    await renderViewWaitingForAnalysis();

    /* The banner surfaces both counts and offers the override button. */
    const banner = await screen.findByTestId('stage1-shrink-refused-banner');
    expect(banner).toBeInTheDocument();
    expect(banner.textContent).toMatch(/6 characters/);
    expect(banner.textContent).toMatch(/replace it with .*1/);
    const acceptBtn = screen.getByRole('button', {
      name: /Accept smaller roster \(1 characters\)/i,
    });
    expect(acceptBtn).toBeInTheDocument();
  });

  it('clicking Accept smaller roster re-fires the analysis with allowStage1Shrink:true', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    analyseManuscriptRejection = new AnalysisError(
      'Cast finalisation would drop from 5 to 1 characters.',
      'stage1_shrink_refused',
      undefined,
      5,
      1,
    );
    await renderViewWaitingForAnalysis();

    /* First call: no override — captured opts must not include the flag. */
    expect((capturedOpts as AnalyseOpts | undefined)?.allowStage1Shrink).toBeUndefined();

    /* Clear the rejection so the second attempt enters the never-resolving
       branch instead of looping forever in the banner. */
    analyseManuscriptRejection = undefined;

    const acceptBtn = await screen.findByRole('button', { name: /Accept smaller roster/i });
    await act(async () => {
      fireEvent.click(acceptBtn);
    });

    /* Wait for the override to land on capturedOpts. The mock overwrites
       on every call, so the most recent capture is the post-click one. */
    await waitFor(() => {
      expect((capturedOpts as AnalyseOpts | undefined)?.allowStage1Shrink).toBe(true);
    });
  });

  it('Dismiss clears the banner without re-firing with the override', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    analyseManuscriptRejection = new AnalysisError(
      'Cast finalisation would drop from 4 to 1 characters.',
      'stage1_shrink_refused',
      undefined,
      4,
      1,
    );
    await renderViewWaitingForAnalysis();
    const banner = await screen.findByTestId('stage1-shrink-refused-banner');
    expect(banner).toBeInTheDocument();

    const dismissBtn = screen.getByRole('button', { name: /Dismiss/i });
    await act(async () => {
      fireEvent.click(dismissBtn);
    });
    await waitFor(() =>
      expect(screen.queryByTestId('stage1-shrink-refused-banner')).not.toBeInTheDocument(),
    );

    /* Dismiss must not trigger a re-fire with the override flag.
       The most recent captured opts are still the original (no override)
       call — the dismiss is purely a UI state change. */
    expect((capturedOpts as AnalyseOpts | undefined)?.allowStage1Shrink).toBeUndefined();
  });
});

describe('AnalysingView — damaged saved voices (#6868)', () => {
  const NAME = 'Analyse without the saved voices';
  const button = () => screen.queryByRole('button', { name: NAME });
  const sent = () => (capturedOpts as AnalyseOpts | undefined)?.analyseWithoutSavedVoices;
  const rejectWith = async (code: string, message = 'The run stopped.') => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    analyseManuscriptRejection = new AnalysisError(message, code, undefined, undefined, undefined, 'Restore the book.');
  };
  const click = async (el: HTMLElement) => {
    await act(async () => {
      fireEvent.click(el);
    });
  };
  afterEach(() => vi.restoreAllMocks());

  it('shows the message, what happens without them, and the button', async () => {
    await rejectWith('saved-voices-damaged', 'The saved voices are damaged.');
    await renderViewWaitingForAnalysis();
    expect(await screen.findByRole('button', { name: NAME })).toHaveClass('min-h-[44px]', 'fine-pointer:min-h-0');
    expect(screen.getAllByText('The saved voices are damaged.')).toHaveLength(1);
    expect(screen.getByText(/characters get new ones\. The damaged file is kept/)).toBeInTheDocument();
    expect(sent()).toBeUndefined();
  });

  it.each(['cast-unreadable', 'unknown', 'lock-contention'])('offers no button for %s', async (code) => {
    await rejectWith(code);
    await renderViewWaitingForAnalysis();
    await screen.findByText('Analysis failed');
    expect(button()).toBeNull();
  });

  it('asks first, sends the choice once, and no later run of this view repeats it', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await rejectWith('saved-voices-damaged');
    const { store, rerender } = await renderViewWaitingForAnalysis();
    await click(await screen.findByRole('button', { name: NAME }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(analyseManuscriptCalls).toHaveLength(1);

    confirm.mockReturnValue(true);
    await click(button()!);
    await waitFor(() => expect(analyseManuscriptCalls).toHaveLength(2));
    expect(sent()).toBe(true);

    /* Stopped again: "Try again" is another run, and asks again. */
    await click(await screen.findByRole('button', { name: /Try again/ }));
    await waitFor(() => expect(analyseManuscriptCalls).toHaveLength(3));
    expect(sent()).toBeUndefined();

    /* The effect runs again for the same click (as when the analyzer drops out and comes back). */
    await click(await screen.findByRole('button', { name: NAME }));
    await waitFor(() => expect(analyseManuscriptCalls).toHaveLength(4));
    expect(sent()).toBe(true);
    const show = async (manuscriptId: string) => {
      await act(async () => {
        rerender(
          <Provider store={store}>
            <AnalysingView manuscriptId={manuscriptId} title="t" wordCount={2440} onComplete={() => {}} />
          </Provider>,
        );
      });
      return sent();
    };
    expect(await show('m2')).toBeUndefined();
    expect(await show('m1')).toBeUndefined();
    expect(analyseManuscriptCalls).toHaveLength(6);
  });

  it('keeps a Start fresh a Start fresh', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await rejectWith('unknown');
    await renderViewWaitingForAnalysis();
    await rejectWith('saved-voices-damaged');
    await click(await screen.findByRole('button', { name: 'Start fresh' }));
    await click(await screen.findByRole('button', { name: NAME }));
    await waitFor(() => expect(sent()).toBe(true));
    expect((capturedOpts as AnalyseOpts | undefined)?.fresh).toBe(true);
  });

  /* The view was left and opened again: only the halted snapshot is left of the stop. */
  const renderHalted = (over: Partial<AnalysisStreamSnapshot> = {}) => {
    const view = renderView('b1');
    act(() => {
      view.store.dispatch(
        analysisActions.setActiveStream({
          bookId: 'b1',
          manuscriptId: 'm1',
          engine: 'gemini',
          phaseId: 0,
          phaseLabel: '',
          phaseProgress: 0,
          remainingMs: null,
          lastTickAt: Date.now(),
          state: 'halted',
          haltCode: 'saved-voices-damaged',
          haltReason: 'The saved voices are damaged.',
          ...over,
        } as AnalysisStreamSnapshot),
      );
    });
    return view;
  };

  it('offers the button from the halted snapshot, and starts the main run with it', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderHalted();
    expect(screen.getByText('The saved voices are damaged.')).toBeInTheDocument();
    await click(screen.getByRole('button', { name: NAME }));
    await waitFor(() => expect(sent()).toBe(true));
  });

  /* The click waits for the analyzer; the run that starts then is another manuscript's. */
  it('the choice is not sent for another manuscript', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    getOllamaHealthSpy.mockResolvedValue({ status: 'unreachable', url: '(test)', error: 'down' });
    const { store, rerender } = renderHalted();
    await click(screen.getByRole('button', { name: NAME }));
    expect(capturedOpts).toBeUndefined();
    await act(async () => {
      rerender(
        <Provider store={store}>
          <AnalysingView manuscriptId="m2" title="t" wordCount={2440} onComplete={() => {}} />
        </Provider>,
      );
    });
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: ['qwen3.5:4b'],
      expectedModel: 'qwen3.5:4b',
      modelPulled: true,
      resident: ['qwen3.5:4b'],
      modelResident: true,
    });
    await click(screen.getByText('Retry'));
    await waitFor(() => expect(capturedOpts).toBeDefined());
    expect(sent()).toBeUndefined();
  });

  it.each([
    ['another book', { manuscriptId: 'm9' }],
    ['busy voices', { haltCode: 'cast-unreadable' }],
    ['a running run', { state: 'running' as const }],
    ['an Include', { kind: 'subset' as const, subsetChapterIds: [3], subsetOrigin: 'include' as const }],
    ['several chapters', { kind: 'subset' as const, subsetChapterIds: [3, 4] }],
  ])('offers none for %s', (_name, over) => {
    renderHalted(over);
    expect(button()).toBeNull();
  });
});

describe('AnalysingView — needs-action phase-card state (#3203)', () => {
  /* cast_incomplete and stage1_shrink_refused are the two setHalted codes
     that are explicitly "not a failure" — they must route the phase card
     to the new neutral needs-action state, never the rose halted state.
     Any other/unknown code is a genuine failure and must still route to
     halted, unchanged — that's the regression this ticket must not cause.
     Driven via a preloaded activeStream snapshot (mirroring the cold-boot
     rehydration describe below) rather than the live click+reject flow —
     cast_incomplete's own auto-resume effect (`retry` nonce bump once
     failedChapters drains to 0) re-fires analyseManuscript forever against
     a rejection mock that never seeds a failed chapter, which is a hazard
     of the live flow, not of the fix itself. */
  function renderViewWithHaltedSnapshot(haltCode: string, haltReason?: string) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
      preloadedState: {
        analysis: {
          activeStream: {
            bookId: 'book-1',
            manuscriptId: 'm1',
            bookTitle: 'the Coalfall Commission',
            engine: 'gemini' as const,
            phaseId: 0,
            phaseLabel: 'Detecting characters',
            phaseProgress: 0.5,
            remainingMs: 0,
            lastTickAt: Date.now(),
            state: 'halted' as const,
            haltCode,
            haltReason,
          },
        },
      },
    });
    return render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
  }

  it('routes the phase card to needs-action (not halted) for a cast_incomplete haltCode', () => {
    renderViewWithHaltedSnapshot('cast_incomplete');
    expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'needs-action');
  });

  it('routes the phase card to needs-action (not halted) for a stage1_shrink_refused haltCode', () => {
    renderViewWithHaltedSnapshot('stage1_shrink_refused');
    expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'needs-action');
  });

  it('still routes the phase card to halted (not needs-action) for an unknown/other haltCode', () => {
    renderViewWithHaltedSnapshot('some_other_error');
    expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'halted');
  });

  /* #3435 — the needs-action state was an icon only; the server's message says
     what to do. */
  it('shows the snapshot haltReason on the needs-action line for a not-a-failure code', () => {
    renderViewWithHaltedSnapshot('cast_incomplete', 'Phase 0 paused - 1 chapter still needs cast detection.');
    expect(screen.getByTestId('analysis-needs-action-line')).toHaveTextContent(
      'Phase 0 paused - 1 chapter still needs cast detection.',
    );
  });

  it('shows no needs-action line for a genuine failure code', () => {
    renderViewWithHaltedSnapshot('some_other_error', 'The analyzer fell over.');
    expect(screen.queryByTestId('analysis-needs-action-line')).not.toBeInTheDocument();
  });
});

describe('AnalysingView — cross-navigation analysis snapshot (B2)', () => {
  it('sets analysis.activeStream when the SSE fires so the AnalysisPill can read from Redux', async () => {
    const { store } = await renderViewWaitingForAnalysis();
    /* The view seeds the snapshot when api.analyseManuscript is called.
       Capturing it via the store proves the cross-navigation surface is
       wired — the pill (B3) reads this same snapshot. */
    await waitFor(() => {
      const snap = store.getState().analysis.activeStream;
      expect(snap).not.toBeNull();
    });
    const snap = store.getState().analysis.activeStream!;
    expect(snap.manuscriptId).toBe('m1');
    expect(snap.bookTitle).toBe('the Coalfall Commission');
    expect(snap.state).toBe('running');
    /* D2 — snapshot captures the engine at start time so the reverse
       local-analyzer guard can decide whether to prompt before a
       user-driven TTS start. Default test setup runs qwen3.5:4b
       (local). Mis-classifying this as remote would silently disable
       the reverse guard. */
    expect(snap.engine).toBe('local');
  });

  it('clicking Pause flips analysis.activeStream.state to paused (middleware will fire api.pauseAnalysis)', async () => {
    const { store } = await renderViewWaitingForAnalysis();
    await waitFor(() => expect(store.getState().analysis.activeStream).not.toBeNull());

    /* Drive the SSE handler to streaming state so the button reads
       "Pause analysis" rather than "Start analysis". A single phase
       tick is enough to flip conn → streaming. */
    await act(async () => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.1 });
    });

    const pauseBtn = await screen.findByRole('button', { name: /pause analysis/i });
    await act(async () => {
      fireEvent.click(pauseBtn);
    });

    await waitFor(() => {
      expect(store.getState().analysis.activeStream?.state).toBe('paused');
    });
  });

  it('server-side pause (aborted code) drops conn to idle: sticky bar unmounts, inline button reads Resume, snapshot is paused', async () => {
    /* #3198 pass 1 finding 2 / pass 5 🟠 20. A pause issued from another
       surface or device reaches this view as the SSE rejecting with
       `AnalysisError('aborted')`. The view's catch must call setConn('idle')
       BEFORE setPaused, or `conn` lingers at 'connecting'/'streaming',
       `isAnalysisRunning` stays true, and the sticky bar stays pinned with a
       pulsing dot and a "Pause analysis" button over cards that say paused.
       This drives the REAL rejection through the real catch — it does not
       dispatch anything itself — and asserts the consequences of the conn
       flip, which are the only observable the fix has.
       Mutation: remove `setConn('idle')` from the aborted branch in
       analysing.tsx → conn stays 'connecting' → the sticky bar is still
       mounted, the inline Resume button never appears → red. */
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    analyseManuscriptRejection = new AnalysisError(
      'Analysis aborted (paused or displaced by a new run).',
      'aborted',
    );
    const { store } = await renderViewWaitingForAnalysis();

    /* Inline Start/Resume button is hidden while isAnalysisRunning; its
       reappearance labelled Resume is exactly "conn is idle again, and
       the run has started once". */
    expect(await screen.findByRole('button', { name: /resume analysis/i })).toBeInTheDocument();
    expect(screen.queryByTestId('sticky-analysis-bar')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /pause analysis/i })).not.toBeInTheDocument();
    /* And the snapshot is paused, not cleared — the pill keeps the Resume
       affordance for the user to navigate back to. */
    expect(store.getState().analysis.activeStream).toMatchObject({
      manuscriptId: 'm1',
      state: 'paused',
    });
  });
});

/* Plan 291 Task 28 fix round 1 (M1): the view owns every warning code the
   middleware does not (analysis-warning-toast.ts). The merge-base advisory these
   cases pinned is deleted; they are retargeted to the one code the server emits
   today, so both `onWarning` wirings (main and subset) stay pinned. */
describe('AnalysingView — analysis warning toast', () => {
  const CODE = 'analyzer-reasoning-overflow-nonstory';

  it('surfaces a warning as a deduped warn toast from the main route', async () => {
    const { store } = await renderViewWaitingForAnalysis();

    await act(async () => {
      capturedOpts?.onWarning?.({ code: CODE, message: 'Front-matter detection fell back.' });
      capturedOpts?.onWarning?.({ code: CODE, message: 'Front-matter detection fell back.' });
    });

    await waitFor(() => {
      const toasts = store.getState().notifications.toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({ kind: 'warn', dedupeKey: CODE, message: 'Front-matter detection fell back.' });
    });
  });

  it('forwards onWarning through the subset (runAnalysisForChapters) route too — the second consumer', async () => {
    /* The `handle` chain ignores unknown kinds, so a missed `onWarning` wire-up
       on the subset route drops the warning with no error anywhere. Drives the
       retry-chapter path, then fires the captured onWarning directly. */
    getBookStateImpl = () =>
      Promise.resolve({
        state: {
          bookId: 'b1',
          manuscriptId: 'm1',
          title: 'the Coalfall Commission',
          author: '',
          series: '',
          seriesPosition: null,
          isStandalone: true,
          manuscriptFile: 'bonus-marlow.txt',
          castConfirmed: false,
          chapters: [
            { id: 44, title: 'Chapter Forty-Two', slug: '44-chapter-forty-two', duration: '0:00' },
          ],
          coverGradient: ['#000', '#fff'],
          createdAt: '2026-05-15T00:00:00.000Z',
          updatedAt: '2026-05-15T00:00:00.000Z',
        },
        cast: null,
        manuscript: null,
        manuscriptEdits: null,
        revisions: null,
        completedSlugs: [],
        changeLog: null,
        analysis: { failedChapterIds: [44] },
      } as BookStateResponse);

    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        notifications: notificationsSlice.reducer,
        analysis: analysisSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    expect(capturedSubsetCall).toBeDefined();
    await act(async () => {
      capturedSubsetCall!.opts?.onWarning?.({ code: CODE, message: 'Front-matter detection fell back.' });
    });

    await waitFor(() => {
      const toasts = store.getState().notifications.toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({ kind: 'warn', dedupeKey: CODE, message: 'Front-matter detection fell back.' });
    });
  });
});

describe('AnalysingView — series-cast carry-over pill (C3)', () => {
  it('renders the pill when the server emits a series-prior event', async () => {
    /* Server emits series-prior once at Phase 0 entry when the
       analyzer has been pre-seeded with characters from prior books
       in the same series. The view dispatches setSeriesPrior into the
       analysis slice; the pill reads from there so it survives
       reload + cross-navigation. */
    await renderViewWaitingForAnalysis();
    /* Drive the captured callback as if the server emitted the event. */
    await act(async () => {
      (capturedOpts as AnalyseOpts | undefined)?.onSeriesPrior?.({
        count: 41,
        names: ['Wren', 'Marlow', 'Oduvan'],
      });
    });
    const pill = await screen.findByTestId('series-prior-pill');
    expect(pill).toBeInTheDocument();
    expect(pill.textContent).toContain('41');
    expect(pill.textContent).toContain('Wren');
    expect(pill.textContent).toContain('Marlow');
    expect(pill.textContent).toContain('Oduvan');
    /* +N appears when the total exceeds the sample. 41 - 3 = 38. */
    expect(pill.textContent).toMatch(/\+38/);
  });

  it('does NOT render the pill when no series-prior event was emitted (standalone / first-in-series)', async () => {
    await renderViewWaitingForAnalysis();
    /* Drive a phase tick to confirm the analysis effect is alive,
       but never emit series-prior. */
    await act(async () => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.2 });
    });
    expect(screen.queryByTestId('series-prior-pill')).not.toBeInTheDocument();
  });
});

/* Regression: a browser reload during an in-flight analysis must NOT
   strand the view on "Start analysis" — layout.tsx populates
   s.analysis.activeStream from api.getAnalysisState on mount, and the
   view's local analysisStarted state must rehydrate from that snapshot
   so the SSE subscribe path opens without a button click. Previously
   the user had to click "Start analysis" before the running run became
   visible in the view (the top-bar pill was correct; the view itself
   wasn't), because the new POST took the server's subscribe path. */
describe('AnalysingView — cold-boot rehydration from analysis slice', () => {
  function renderViewWithActiveStream(state: 'running' | 'paused' | 'halted') {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      },
      preloadedState: {
        analysis: {
          activeStream: {
            bookId: 'book-1',
            manuscriptId: 'm1',
            bookTitle: 'the Coalfall Commission',
            engine: 'gemini' as const,
            phaseId: 1,
            phaseLabel: 'Parsing & attribution',
            phaseProgress: 0.32,
            remainingMs: 45_000,
            lastTickAt: Date.now() - 2_000,
            state,
          },
        },
      },
    });
    return {
      store,
      ...render(
        <Provider store={store}>
          <AnalysingView
            manuscriptId="m1"
            title="the Coalfall Commission"
            wordCount={2440}
            onComplete={() => {}}
          />
        </Provider>,
      ),
    };
  }

  it('auto-subscribes the SSE when the slice snapshot says state=running (no click needed)', async () => {
    renderViewWithActiveStream('running');
    /* The fetch fires without anyone clicking Start — proving the view
       reconnected from the cross-navigation snapshot on its own. */
    await waitFor(() => expect(capturedOpts).toBeDefined());
    /* And the button now reads Pause (running), not Start. */
    expect(await screen.findByRole('button', { name: /pause analysis/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /start analysis/i })).not.toBeInTheDocument();
    /* #3169: a cold-boot running snapshot must render phase 0 as active/
       streaming (no click involved) — proving `started` picks up
       analysisStarted from the rehydrate path, not just an explicit click. */
    expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'streaming');
  });

  it('does NOT auto-subscribe when state=paused but labels the button "Resume analysis"', async () => {
    renderViewWithActiveStream('paused');
    /* Button reads Resume — proving hasStartedOnceRef was set from the
       snapshot even though analysisStarted stayed false. The
       findByRole flushes the cold-boot effect's microtasks, so by the
       time the assertion lands the analysis effect has had its chance
       to (incorrectly) fire and demonstrably hasn't — capturedOpts is
       still undefined. */
    expect(await screen.findByRole('button', { name: /resume analysis/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /start analysis/i })).not.toBeInTheDocument();
    expect(capturedOpts).toBeUndefined();
  });

  /* #3198 pass 1 🔴 (B) / pass 4 🔴 11 / pass 5 🔴 18 — the `runState`
     manuscript guard at the derivePhaseState call site in analysing.tsx.
     `analysis.activeStream` is ONE global slot, and a sibling tab's
     broadcast replaces it wholesale with no bookId filter
     (broadcast-middleware.ts, applyExternalAnalysisSnapshot). So: this tab
     is streaming Book A; another tab pauses Book B; the slot now holds a
     PAUSED snapshot for m2 while m1's run is live and ticking.

     The earlier version of this test preloaded the foreign snapshot into a
     never-started view, where `started` is false by its own independent
     route and derivePhaseState returns 'pending' whether or not the
     runState guard exists — removing the guard left the whole suite green.
     Here `started` is true by a route the snapshot has no part in (the
     user clicked Start: analysisStarted), so the ONLY thing between the
     foreign paused snapshot and a paused card is the guard.
     Mutation: replace the guarded read with the unguarded
     `runState: activeStreamSnapshot?.state ?? 'running'` → derivePhaseState
     gets runState 'paused' with started true → chip reads 'paused' → red. */
  it('keeps a LIVE run rendering active when a sibling tab\'s broadcast drops a paused snapshot for a DIFFERENT manuscript into the slot', async () => {
    const { store } = await renderViewWaitingForAnalysis();
    /* The view seeded its own m1 running snapshot on Start; one tick makes
       conn 'streaming' so the chip's active form is 'streaming'. */
    await act(async () => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.3 });
    });
    expect(store.getState().analysis.activeStream?.manuscriptId).toBe('m1');
    expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'streaming');

    /* Sibling tab pauses Book B → inbound broadcast replaces the slot. */
    await act(async () => {
      store.dispatch(
        analysisActions.applyExternalAnalysisSnapshot({
          bookId: 'book-2',
          manuscriptId: 'm2',
          bookTitle: 'Different Book',
          engine: 'gemini',
          phaseId: 0,
          phaseLabel: 'Detecting characters',
          phaseProgress: 0.1,
          remainingMs: 0,
          lastTickAt: Date.now(),
          state: 'paused',
        }),
      );
    });
    expect(store.getState().analysis.activeStream?.manuscriptId).toBe('m2');
    expect(store.getState().analysis.activeStream?.state).toBe('paused');

    /* m1 is still streaming on its own connection: the card must stay
       active, not adopt m2's paused state. */
    expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'streaming');
  });

  /* Fix round 1 (#3169 review finding 1): the rehydrate effect only writes
     hasStartedOnceRef.current = true for a paused/halted snapshot — a ref
     write, which triggers no re-render on its own. Reading
     activeStreamSnapshot directly in the `started` expression (rather than
     relying solely on that ref) means phase 0 reads correctly on the very
     FIRST render, before the effect has had any chance to run. Assert
     synchronously with getBy… (no findBy/waitFor) so a regression back to
     the ref-only expression — correct only once some unrelated effect
     happens to force a re-render — shows up as a hard failure here rather
     than as a timing-dependent flash a test could accidentally paper over. */
  it('renders phase 0 as paused SYNCHRONOUSLY (first render, no awaited re-render) for a cold-boot paused snapshot', () => {
    renderViewWithActiveStream('paused');
    expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'paused');
  });

  it('renders phase 0 as halted SYNCHRONOUSLY (first render, no awaited re-render) for a cold-boot halted snapshot', () => {
    renderViewWithActiveStream('halted');
    expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'halted');
  });
});

/* Bug D regression — the "Overall" progress bar inside the analysing
   view used a naive (phase + phaseProgress) / 3 average while the
   header pill used the work-weighted 0.45/0.5/0.05 formula. At 20%
   through phase 1, naive said 40% but the pill said 55%. Both now use
   the shared `computeOverallProgress` helper, so the % the view renders
   must match the helper. */
describe('AnalysingView — overall progress matches shared helper', () => {
  it('renders 55% at 20% through phase 1 (the screenshot mismatch case)', async () => {
    await renderViewWaitingForAnalysis();
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 1, progress: 0.2 });
    });
    /* The "Overall" line is a single ranged region with the percent
       rendered next to the label. Probe for the literal "55%". */
    expect(screen.getByText('55%')).toBeInTheDocument();
    /* Anti-regression: the old naive-average buggy value must NOT be on
       screen for this state. */
    expect(screen.queryByText('40%')).not.toBeInTheDocument();
  });
});

/* Plan 118 — the request `model` is gated so the per-phase split can take
   effect. Uses a Gemini model prop so isAnalyzerReady is true without the
   Ollama probe (cloud analyzers have no local lifecycle to wait on). */
describe('AnalysingView — request-model gating (plan 118)', () => {
  async function renderAndStart(opts: {
    modelProp: string;
    splitActive?: boolean;
    explicit?: boolean;
  }) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      },
      preloadedState: {
        ui: {
          ...uiSlice.getInitialState(),
          selectedModel: opts.modelProp,
          selectedModelExplicit: opts.explicit ?? false,
        } as ReturnType<typeof uiSlice.getInitialState>,
        account: {
          ...accountSlice.getInitialState(),
          analyzerPhase0Model: opts.splitActive ? 'gemma-4-31b-it' : null,
          analyzerPhase1Model: opts.splitActive ? 'gemini-3.1-flash-lite' : null,
        } as ReturnType<typeof accountSlice.getInitialState>,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView manuscriptId="m1" title="the Coalfall Commission" model={opts.modelProp} onComplete={() => {}} />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());
  }

  it('sends the selected model when the split is OFF (single-model path preserved)', async () => {
    await renderAndStart({ modelProp: 'gemini-3.1-flash-lite', splitActive: false });
    expect(capturedOpts?.model).toBe('gemini-3.1-flash-lite');
  });

  it('omits the model when the split is ON and no explicit per-run pick (lets per-phase settings apply)', async () => {
    await renderAndStart({ modelProp: 'gemini-3.1-flash-lite', splitActive: true, explicit: false });
    expect(capturedOpts?.model).toBeUndefined();
  });

  it('sends the model when the split is ON but the user made an explicit per-run pick', async () => {
    await renderAndStart({ modelProp: 'gemini-2.5-flash', splitActive: true, explicit: true });
    expect(capturedOpts?.model).toBe('gemini-2.5-flash');
  });
});

/* Regression: the readiness gate must follow the model the run ACTUALLY uses
   (the per-phase split), NOT ui.selectedModel. Field report: the account
   default seeds ui.selectedModel to a local Ollama model on every boot, but the
   per-phase dropdowns route the run to Gemini — and the view stayed "stuck on
   Ollama" (Ollama-not-reachable pill, "Waiting for analyzer…", needs-VRAM hint)
   even though the cloud run never touches Ollama. */
describe('AnalysingView — readiness gate follows the effective per-phase model', () => {
  function makeStore(opts: {
    selectedModel: string;
    phase0?: string | null;
    phase1?: string | null;
  }) {
    return configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      },
      preloadedState: {
        ui: {
          ...uiSlice.getInitialState(),
          selectedModel: opts.selectedModel,
          selectedModelExplicit: false,
        } as ReturnType<typeof uiSlice.getInitialState>,
        account: {
          ...accountSlice.getInitialState(),
          analyzerPhase0Model: opts.phase0 ?? null,
          analyzerPhase1Model: opts.phase1 ?? null,
        } as ReturnType<typeof accountSlice.getInitialState>,
      },
    });
  }

  it('does not gate on (or even probe) Ollama when the split routes both phases to cloud, despite a local ui.selectedModel', async () => {
    /* Even with Ollama down, a cloud run must not be blocked by it. */
    getOllamaHealthSpy.mockResolvedValue({
      status: 'unreachable',
      url: '(test)',
      error: 'connect ECONNREFUSED',
    });
    const store = makeStore({
      selectedModel: 'qwen3.5:4b', // stale local default seeded from account
      phase0: 'gemma-4-31b-it', // per-phase split → both cloud
      phase1: 'gemini-3.1-flash-lite',
    });
    render(
      <Provider store={store}>
        <AnalysingView manuscriptId="m1" title="the Coalfall Commission" model="qwen3.5:4b" onComplete={() => {}} />
      </Provider>,
    );
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    expect(startBtn).toBeEnabled();
    expect(screen.queryByText(/Ollama not reachable/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Waiting for analyzer/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/resident in VRAM/i)).not.toBeInTheDocument();
    /* The probe effect is gated on isLocalAnalyzer — a cloud-effective run must
       never reach out to Ollama at all. */
    expect(getOllamaHealthSpy).not.toHaveBeenCalled();
  });

  it('still gates on Ollama when the effective run IS local (split off, local default)', async () => {
    getOllamaHealthSpy.mockResolvedValue({
      status: 'unreachable',
      url: '(test)',
      error: 'connect ECONNREFUSED',
    });
    const store = makeStore({ selectedModel: 'qwen3.5:4b' }); // no per-phase split
    render(
      <Provider store={store}>
        <AnalysingView manuscriptId="m1" title="the Coalfall Commission" model="qwen3.5:4b" onComplete={() => {}} />
      </Provider>,
    );
    expect(await screen.findByText(/Ollama not reachable/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /waiting for analyzer/i })).toBeDisabled();
  });
});

describe('AnalysingView — Wave 2 brand manifesto', () => {
  it('renders "Many voices, one machine." on the analysing screen', () => {
    renderView();
    expect(screen.getByText('Many voices, one machine.')).toBeInTheDocument();
  });
});

describe('AnalysingView — fs-19 classified failure remediation', () => {
  function makeBookStateWithErrors(
    failedIds: number[],
    failedChapterErrors: Record<
      string,
      { code: string; message: string; remediation: string; phase: 'cast' | 'attribution' }
    >,
  ): BookStateResponse {
    return {
      state: {
        bookId: 'b1',
        manuscriptId: 'm1',
        title: 'the Coalfall Commission',
        author: '',
        series: '',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'bonus-marlow.txt',
        castConfirmed: false,
        chapters: [
          { id: 2, title: 'Chapter Two', slug: '2-chapter-two', duration: '0:00' },
          { id: 3, title: 'Chapter Three', slug: '3-chapter-three', duration: '0:00' },
          { id: 4, title: 'Chapter Four', slug: '4-chapter-four', duration: '0:00' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: '2026-05-15T00:00:00.000Z',
        updatedAt: '2026-05-15T00:00:00.000Z',
      },
      cast: null,
      manuscript: null,
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      changeLog: null,
      analysis: { failedChapterIds: failedIds, failedChapterErrors },
    };
  }

  it('renders remediation from a live chapter-failed event (fs-19 analysis half)', async () => {
    getBookStateImpl = () =>
      Promise.resolve(makeBookStateWithErrors([], {}));

    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());

    await act(async () => {
      capturedOpts!.onChapterFailed!({
        chapterId: 2,
        message: 'The analyzer could not be reached…',
        code: 'analyzer-unreachable',
        remediation: 'Check that Ollama is running…',
      });
    });

    expect(await screen.findByText(/What to do:/)).toBeInTheDocument();
    expect(screen.getByText(/Check that Ollama is running…/)).toBeInTheDocument();
  });

  it('hydrates remediation from book-state failedChapterErrors after reload', async () => {
    getBookStateImpl = () =>
      Promise.resolve(
        makeBookStateWithErrors([3], {
          '3': {
            code: 'attribution-incomplete',
            message: 'Some lines may be unattributed…',
            remediation: 'Click Retry…',
            phase: 'attribution',
          },
        }),
      );

    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    expect(await screen.findByText(/Some lines may be unattributed…/)).toBeInTheDocument();
    expect(screen.getByText(/What to do:/)).toBeInTheDocument();
    expect(screen.getByText(/Click Retry…/)).toBeInTheDocument();
  });

  it('keeps the legacy generic line when no record exists', async () => {
    getBookStateImpl = () =>
      Promise.resolve(makeBookStateWithErrors([4], {}));

    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, account: accountSlice.reducer, bookMeta: bookMetaSlice.reducer, analysis: analysisSlice.reducer },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    expect(
      await screen.findByText(/failed on a previous attempt/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/What to do:/)).not.toBeInTheDocument();
  });

  it('failed-row with known code renders More-help link (fe-29)', async () => {
    getBookStateImpl = () =>
      Promise.resolve(makeBookStateWithErrors([2], {}));

    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());

    await act(async () => {
      capturedOpts!.onChapterFailed!({
        chapterId: 2,
        message: 'Ollama not reachable.',
        code: 'analyzer-unreachable',
        remediation: 'Check that Ollama is running.',
      });
    });

    const link = await screen.findByRole('link', { name: /more help/i });
    expect(link).toHaveAttribute('href', '#/help?code=analyzer-unreachable');
  });

  it('failed-row with remediation but no code suppresses More-help link (fe-29)', async () => {
    getBookStateImpl = () =>
      Promise.resolve(makeBookStateWithErrors([2], {}));

    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());

    await act(async () => {
      capturedOpts!.onChapterFailed!({
        chapterId: 2,
        message: 'Something went wrong.',
        remediation: 'Try again later.',
        /* no code */
      });
    });

    await screen.findByText(/Try again later\./);
    expect(screen.queryByRole('link', { name: /more help/i })).toBeNull();
  });

  it('keeps failure classification (code + remediation) when a retried chapter re-fails', async () => {
    /* Regression: handleRetryChapter's onChapterFailed only forwarded
       `message`, dropping `code` and `remediation`, so the "What to do:"
       line vanished after a retry that re-failed. */
    getBookStateImpl = () =>
      Promise.resolve(makeBookStateWithErrors([2], {}));

    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          bookId="b1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    /* Click Retry on the hydrated row — this fires runAnalysisForChapters
       and captures its opts in capturedSubsetCall. */
    const retryBtn = await screen.findByRole('button', { name: /retry chapter/i });
    await act(async () => {
      fireEvent.click(retryBtn);
    });
    expect(capturedSubsetCall).toBeDefined();

    /* The server re-emits chapter-failed with classification fields. */
    await act(async () => {
      capturedSubsetCall!.opts!.onChapterFailed!({
        chapterId: 2,
        message: 'The analyzer could not be reached…',
        code: 'analyzer-unreachable',
        remediation: 'Check that Ollama is running…',
      });
    });

    /* The "What to do:" label and remediation text must still be visible. */
    expect(await screen.findByText(/What to do:/)).toBeInTheDocument();
    expect(screen.getByText(/Check that Ollama is running…/)).toBeInTheDocument();
  });
});

/* #3084 F7 — the run-level "How to fix" block. Two things this pins:
   (1) the three-way rule FailureFixList owns — a `settingKey` entry deep-links
       into Advanced Settings, a published `wikiPage` entry is a wiki link, an
       unrecognised `wikiPage` and a label-only entry are plain text; and
   (2) the survival path — a halted run whose fixes live on the slice snapshot
       (`haltFixes`) rather than on a live `error` object still renders them.
   The per-chapter "What to do:" block is deliberately NOT covered here: the
   plan excludes it, and a chapter failure never carries `fixes`.
   Mutations these cases pin (plan Step 5): flipping the inline block's guard in
   `analysing.tsx` to `false` reddens the first case (`findByText('How to fix:')`
   never resolves); deleting `snap.haltFixes = action.payload.fixes` from
   `setHalted` reddens the second. */
const RUN_FIXES = [
  {
    label: 'Lower Gemini max input tokens per request',
    settingKey: 'analyzer.gemini.maxInputTokensPerRequest',
  },
  { label: 'Switch to a different analyzer model' },
  {
    label: 'Read: When a model thinks past its output limit',
    wikiPage: 'Analysis-and-the-Analyzer',
  },
  { label: 'Read: a page this build does not publish', wikiPage: 'Not-A-Real-Page' },
];

describe('AnalysingView — run-level "How to fix" block (#3084 F7)', () => {
  it('renders the list from the terminal error, linking the settings that fix it', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    analyseManuscriptRejection = new AnalysisError(
      'Gemini stopped after 65536 output tokens without finishing.',
      'analyzer-reasoning-overflow',
      undefined,
      undefined,
      undefined,
      'Then resume — finished chapters are kept.',
      RUN_FIXES,
    );
    await renderViewWaitingForAnalysis();

    expect(await screen.findByText('How to fix:')).toBeInTheDocument();

    /* A `settingKey` entry is the F7 deep link — the same URL the persistent
       toast offers, built by fixHref through the router's `?focus=` param. */
    const knobHref = screen
      .getByRole('link', { name: /Lower Gemini max input tokens per request/ })
      .getAttribute('href');
    expect(knobHref).toBe('#/advanced?focus=analyzer.gemini.maxInputTokensPerRequest');

    /* A published `wikiPage` entry is an outbound wiki link — the exact URL
       wikiUrl builds, from the same WIKI_BASE this build publishes under. */
    const wikiHref = screen
      .getByRole('link', { name: /Read: When a model thinks past its output limit/ })
      .getAttribute('href');
    expect(wikiHref).toBe(`${WIKI_BASE}/Analysis-and-the-Analyzer`);

    /* An unrecognised `wikiPage` must be plain text, never a broken link. */
    expect(screen.queryByRole('link', { name: /a page this build does not publish/ })).toBeNull();
    expect(screen.getByText('Read: a page this build does not publish')).toBeInTheDocument();

    /* A label-only fix ("switch model") is plain text — no href to invent. */
    expect(screen.queryByRole('link', { name: /Switch to a different analyzer model/ })).toBeNull();
  });

  it('renders haltFixes for a halted run with no live error', async () => {
    /* The rejoin/navigate-away case: the view remounted after the failure, so
       its own `error` state is empty and only the slice snapshot carries the
       list — which is exactly what the middleware's setHalted wrote. */
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
      preloadedState: {
        analysis: {
          activeStream: {
            bookId: 'book-1',
            manuscriptId: 'm1',
            bookTitle: 'the Coalfall Commission',
            engine: 'gemini' as const,
            phaseId: 1,
            phaseLabel: 'Parsing & attribution',
            phaseProgress: 0.32,
            remainingMs: 45_000,
            lastTickAt: Date.now() - 2_000,
            state: 'halted' as const,
            haltCode: 'analyzer-reasoning-overflow',
            haltReason: 'Gemini stopped after 65536 output tokens without finishing.',
            haltFixes: RUN_FIXES,
          },
        },
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="m1"
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );

    expect(await screen.findByText('How to fix:')).toBeInTheDocument();
    expect(
      screen
        .getByRole('link', { name: /Lower Gemini max input tokens per request/ })
        .getAttribute('href'),
    ).toBe('#/advanced?focus=analyzer.gemini.maxInputTokensPerRequest');
  });

  /* The behaviour this list must not disturb: a terminal error that names
     nothing actionable renders the banner it always did — no empty "How to
     fix:" heading, no placeholder list. */
  it('renders no "How to fix" list when the error carries no fixes (unchanged behaviour)', async () => {
    const { AnalysisError } = await vi.importActual<typeof import('../lib/api')>('../lib/api');
    analyseManuscriptRejection = new AnalysisError('boom', 'attribution_drift');
    await renderViewWaitingForAnalysis();

    expect(await screen.findByText('Analysis failed')).toBeInTheDocument();
    expect(screen.queryByText('How to fix:')).toBeNull();
  });
});

/* #4916 — the sticky analysis bar's header chip must read the model the
   server actually ran (the SSE `phase` event's `model` field), like the
   phase cards already do, instead of the client's Redux selection. The
   view-test store's un-hydrated default is qwen3.5:4b (ui.selectedModel
   is seeded from DEFAULT_MODEL), so the Gemma label can only appear once
   the event's model reaches BOTH chip copies as props. */
describe('AnalysingView — model chip reads "Starting…" until the server names the model (#5156)', () => {
  it('names the saved selection while idle, then "Starting…" until each phase reports its model', async () => {
    renderView();
    const startBtn = await screen.findByRole('button', { name: /start analysis/i });
    /* Idle: the saved selection (qwen3.5:4b here) is the next-run pick. */
    for (const phaseId of [0, 1]) {
      expect(screen.getByTestId(`phase-model-chip-${phaseId}`).textContent).toContain('Qwen3.5 4B');
    }
    await act(async () => {
      fireEvent.click(startBtn);
    });
    await waitFor(() => expect(capturedOpts).toBeDefined());

    const before = screen.getAllByTestId('phase-model-chip-0');
    expect(before).toHaveLength(2);
    for (const chip of before) {
      expect(chip.textContent).toContain('Starting…');
      expect(chip.textContent).not.toContain('Qwen3.5 4B');
    }
    expect(screen.getByTestId('phase-model-chip-1').textContent).toContain('Starting…');

    act(() => {
      capturedOpts!.onPhase!({ phaseId: 0, progress: 0.05, model: 'gemma-4-26b-a4b-it' });
    });
    const after = screen.getAllByTestId('phase-model-chip-0');
    expect(after).toHaveLength(2);
    for (const chip of after) {
      expect(chip.textContent).toContain('Gemma 4 26B');
      expect(chip.textContent).not.toContain('Starting');
    }
    expect(screen.getByTestId('phase-model-chip-1').textContent).toContain('Starting…');
  });
});

/* #5156 — a run that has started but is not live names only a model the run
   reported: the snapshot's model on the card of the phase it was reported
   for, "Model not reported" on every other unreported card. The store's saved
   selection here is qwen3.5:4b. */
describe('AnalysingView — a not-live started run names only a reported model (#5156)', () => {
  function renderViewWithSnapshot(
    over: Partial<AnalysisStreamSnapshot> = {},
  ) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
      preloadedState: {
        analysis: {
          activeStream: {
            bookId: 'book-1',
            manuscriptId: 'm1',
            bookTitle: 'the Coalfall Commission',
            engine: 'gemini' as const,
            phaseId: 0,
            phaseLabel: 'Detecting characters',
            phaseProgress: 0.32,
            remainingMs: null,
            lastTickAt: Date.now() - 2_000,
            state: 'paused' as const,
            ...over,
          },
        },
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView manuscriptId="m1" title="the Coalfall Commission" wordCount={2440} onComplete={() => {}} />
      </Provider>,
    );
    return store;
  }
  const chipText = (phaseId: number) => getPhaseCardChip(phaseId).textContent ?? '';
  const expectSeededPhase0 = () => {
    expect(chipText(0)).toContain('Gemma 4 26B');
    expect(chipText(1)).toContain('Model not reported');
    expect(chipText(1)).not.toContain('Qwen3.5 4B');
  };

  it('1: a paused snapshot seeds the card of modelPhaseId; the other card reads "Model not reported"', async () => {
    renderViewWithSnapshot({ model: 'gemma-4-26b-a4b-it', modelPhaseId: 0 });
    await screen.findByRole('button', { name: /resume analysis/i });
    expectSeededPhase0();
  });

  it('2: the seed follows modelPhaseId, not the snapshot\'s frontier phaseId', async () => {
    renderViewWithSnapshot({ phaseId: 1, model: 'gemma-4-26b-a4b-it', modelPhaseId: 0 });
    await screen.findByRole('button', { name: /resume analysis/i });
    expect(chipText(1)).not.toContain('Gemma 4 26B');
    expectSeededPhase0();
  });

  it('3: a halted snapshot shows the same labels', async () => {
    renderViewWithSnapshot({
      state: 'halted',
      haltCode: 'attribution_drift',
      haltReason: 'drift',
      model: 'gemma-4-26b-a4b-it',
      modelPhaseId: 0,
    });
    await screen.findByRole('button', { name: /resume analysis/i });
    expect(getPhaseCardChip(0)).toHaveAttribute('data-phase-state', 'halted');
    expectSeededPhase0();
  });

  it('4: a never-started view keeps the saved selection on both cards', async () => {
    renderView();
    await screen.findByRole('button', { name: /start analysis/i });
    for (const phaseId of [0, 1]) expect(chipText(phaseId)).toContain('Qwen3.5 4B');
  });

  it('5: a run started in view, then paused after only phase-0 events', async () => {
    await renderViewWaitingForAnalysis();
    act(() => {
      capturedOpts!.onPhase!({ phaseId: 0, progress: 0.2, model: 'gemma-4-26b-a4b-it' });
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: /pause analysis/i })[0]);
    });
    await screen.findByRole('button', { name: /resume analysis/i });
    expectSeededPhase0();
  });

  it('the view\'s own frontier tick stores the model with its phase', async () => {
    const { store } = await renderViewWaitingForAnalysis();
    act(() => {
      capturedOpts!.onPhase!({ phaseId: 1, progress: 0.2, model: 'gemma-4-26b-a4b-it' });
    });
    expect(store.getState().analysis.activeStream).toMatchObject({
      phaseId: 1,
      model: 'gemma-4-26b-a4b-it',
      modelPhaseId: 1,
    });
  });

  it('a paused snapshot with no pair reads "Model not reported" on both cards', async () => {
    renderViewWithSnapshot();
    await screen.findByRole('button', { name: /resume analysis/i });
    for (const phaseId of [0, 1]) expect(chipText(phaseId)).toContain('Model not reported');
  });

  it('6: a snapshot restored from the server answer after a reload seeds the same way', async () => {
    /* The shape both restore paths build (layout.tsx, analysis-stream-middleware.ts). */
    renderViewWithSnapshot({
      serverConfirmed: true,
      kind: 'main',
      ...restoredModelPair({ model: 'gemma-4-26b-a4b-it', modelPhaseId: 0 }),
    });
    await screen.findByRole('button', { name: /resume analysis/i });
    expect(capturedOpts).toBeUndefined();
    expectSeededPhase0();
  });
});

describe('AnalysingView — sticky bar chip mirrors the server-reported model (#4916)', () => {
  it('both phase-model-chip-0 elements (card + sticky) show the same Gemma label after a phase event', async () => {
    await renderViewWaitingForAnalysis();
    act(() => {
      capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.05, model: 'gemma-4-26b-a4b-it' });
    });
    /* While the run is live there are exactly two chip-0 instances: the
       PhaseCard's and the sticky bar's. Both must carry the
       server-reported Gemma label, not the store's qwen3.5:4b default. */
    const chips = screen.getAllByTestId('phase-model-chip-0');
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      expect(chip.textContent).toContain('Gemma 4 26B');
      expect(chip.textContent).not.toContain('Qwen3.5 4B');
    }
    /* Same label, same text — the bar must not drift from the card. */
    expect(chips[0].textContent).toBe(chips[1].textContent);
  });
});


describe('AnalysingView — the Start gate with nothing chosen (#5127)', () => {
  function renderWithAutomatic(resident: string[]) {
    getOllamaHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      models: resident,
      expectedModel: 'some:tag',
      modelPulled: true,
      resident,
      modelResident: true,
    });
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
      preloadedState: {
        account: {
          ...accountSlice.getInitialState(),
          defaultAnalysisModel: null,
          automaticAnalysisModel: 'some:tag',
        } as ReturnType<typeof accountSlice.getInitialState>,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView manuscriptId="m1" title="t" wordCount={100} onComplete={() => {}} />
      </Provider>,
    );
  }

  it('(c) enables Start when the automatic model is resident', async () => {
    renderWithAutomatic(['some:tag']);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /start analysis/i })).toBeEnabled(),
    );
  });

  it('(c) keeps Start closed when only another model is resident', async () => {
    renderWithAutomatic(['qwen3.5:4b']);
    await waitFor(() => expect(getOllamaHealthSpy).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    const start = screen.queryByRole('button', { name: /start analysis/i });
    expect(start === null || (start as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('AnalysingView — re-reads the account settings when it opens (#5127)', () => {
  it('(d) reads them once on mount, and a failed read leaves the view and account.status as they were', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getUserSettingsSpy.mockRejectedValue(new Error('offline'));
    const { store } = renderView();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(getUserSettingsSpy).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('button', { name: /start analysis/i })).toBeInTheDocument();
    expect(store.getState().account.status).toBe('idle');
    warn.mockRestore();
  });

  it('(e) the failure-card select shows a display model that is in no option group', async () => {
    analyseManuscriptRejection = new Error('boom');
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        notifications: notificationsSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
      },
      preloadedState: {
        account: {
          ...accountSlice.getInitialState(),
          defaultAnalysisModel: null,
          automaticAnalysisModel: 'gemini-unlisted-exp',
        } as ReturnType<typeof accountSlice.getInitialState>,
      },
    });
    render(
      <Provider store={store}>
        <AnalysingView manuscriptId="m1" title="t" wordCount={100} onComplete={() => {}} />
      </Provider>,
    );
    const start = await screen.findByRole('button', { name: /start analysis/i });
    await waitFor(() => expect(start).toBeEnabled());
    await act(async () => {
      fireEvent.click(start);
    });
    await screen.findByText('Analysis failed');
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: /^model/i });
    expect(select.value).toBe('gemini-unlisted-exp');
    expect(select.options[0].value).toBe('gemini-unlisted-exp');
    expect(select.options[0].textContent).toBe('gemini-unlisted-exp');
  });
});

/* Plan 302 Task 11 (#4013) — the book's cover beside the heading. */
describe('AnalysingView cover tile', () => {
  const URL_V1 = '/api/books/b1/cover?v=1';

  function renderCover(bookId: string | undefined, books: Partial<LibraryBook>[] = []) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        notifications: notificationsSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        library: librarySlice.reducer,
      },
      preloadedState: {
        library: { ...librarySlice.getInitialState(), books: books as LibraryBook[] },
      },
    });
    return render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId={undefined}
          bookId={bookId}
          title="the Coalfall Commission"
          wordCount={2440}
          onComplete={() => {}}
        />
      </Provider>,
    );
  }

  const image = () => screen.queryByTestId<HTMLImageElement>('analysing-cover-image');

  it('shows the cover beside the heading when meta has a URL', async () => {
    getCoverMetaSpy.mockResolvedValue({ coverImageUrl: URL_V1, source: 'epub', searching: false });
    renderCover('b1');
    await waitFor(() => expect(image()).not.toBeNull());
    expect(image()).toHaveAttribute('src', URL_V1);
    expect(image()).toHaveAttribute('alt', '');
    const tile = screen.getByTestId('analysing-cover');
    expect(tile.parentElement).toHaveClass('flex-col', 'sm:flex-row');
    expect(tile.parentElement).toContainElement(screen.getByRole('heading', { level: 1 }));
    expect(screen.queryByText('Finding a cover…')).toBeNull();
  });

  it('shows the tile once a later poll finds a cover', async () => {
    vi.useFakeTimers();
    try {
      getCoverMetaSpy
        .mockResolvedValueOnce({ coverImageUrl: null, source: null, searching: true })
        .mockResolvedValue({ coverImageUrl: URL_V1, source: 'openlibrary', searching: false });
      renderCover('b1', [{ bookId: 'b1', coverGradient: ['#111111', '#222222'] }]);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByText('Finding a cover…')).toBeInTheDocument();
      expect(screen.getByTestId('analysing-cover').style.background).toContain('rgb(17, 17, 17)');
      expect(image()).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(image()).toHaveAttribute('src', URL_V1);
      expect(screen.queryByText('Finding a cover…')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the plain gradient after 2 minutes of searching', async () => {
    vi.useFakeTimers();
    try {
      getCoverMetaSpy.mockResolvedValue({ coverImageUrl: null, source: null, searching: true });
      renderCover('b1');
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(screen.queryByText('Finding a cover…')).toBeNull();
      expect(screen.getByTestId('analysing-cover')).toBeInTheDocument();
      expect(image()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the plain gradient for a coverless legacy book, after one call', async () => {
    getCoverMetaSpy.mockResolvedValue({ coverImageUrl: null, source: null, searching: false });
    renderCover('b1');
    await act(async () => {});
    expect(screen.getByTestId('analysing-cover')).toBeInTheDocument();
    expect(screen.queryByText('Finding a cover…')).toBeNull();
    expect(image()).toBeNull();
    expect(getCoverMetaSpy).toHaveBeenCalledTimes(1);
  });

  it('has no tile and makes no call without a bookId', async () => {
    renderCover(undefined);
    await act(async () => {});
    expect(screen.queryByTestId('analysing-cover')).toBeNull();
    expect(getCoverMetaSpy).not.toHaveBeenCalled();
  });

  it('shows the library cover at once on a reload, before any answer', () => {
    renderCover('b1', [{ bookId: 'b1', coverImageUrl: URL_V1 }]);
    expect(image()).toHaveAttribute('src', URL_V1);
  });

  it('falls back to the gradient when the image fails to load', () => {
    renderCover('b1', [{ bookId: 'b1', coverImageUrl: URL_V1 }]);
    fireEvent.error(image()!);
    expect(image()).toBeNull();
    expect(screen.getByTestId('analysing-cover')).toBeInTheDocument();
  });
});
