// Pairs with docs/features/archive/16-generation-stream.md

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor, act } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { MemoryRouter, Outlet, Routes, Route, useNavigate } from 'react-router';
import { chaptersSlice, STALL_THRESHOLD_MS } from '../store/chapters-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { loadedPair } from '../store/loaded-book-slice.test-helpers';
import { uiSlice, uiActions } from '../store/ui-slice';
import { RESTRUCTURING_REASON } from '../store/restructure-lock';
import { changeLogSlice } from '../store/change-log-slice';
import { castSlice, castActions } from '../store/cast-slice';
import { librarySlice } from '../store/library-slice';
import { accountSlice } from '../store/account-slice';
import { queueSlice } from '../store/queue-slice';
import { bookMetaSlice } from '../store/book-meta-slice';
import { analysisSlice, analysisActions, type AnalysisStreamSnapshot } from '../store/analysis-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { analysisStreamMiddleware } from '../store/analysis-stream-middleware';
import { GenerationView, ChapterSegmentStrip, __resetIncludeRollbackPendingForTests } from './generation';
import { textHashForStale } from '../lib/stale-chapters';
import { MOCK_QA_REPORT } from '../data/qa-report';
import { api, AnalysisError } from '../lib/api';
import { useTtsLifecycle } from '../lib/use-tts-lifecycle';
import type { LayoutContext } from '../components/layout';
import type { Chapter, Character, Sentence, TtsModelKey } from '../lib/types';
import type { ComponentProps } from 'react';

/* After plan 30 G1, GenerationView reads its TTS pill state from a
   Layout-owned `useTtsLifecycle()` via outlet context. The test harness
   invokes the hook itself so existing assertions against `loadSidecar` /
   `unloadAnalyzer` / `getSidecarHealth` keep firing through the hook the
   way they did when the state lived inline on the view. */
function HostedGenerationView({
  initialEntry,
  ...props
}: ComponentProps<typeof GenerationView> & { initialEntry?: string }) {
  return (
    <MemoryRouter initialEntries={initialEntry ? [initialEntry] : undefined}>
      <Routes>
        <Route element={<HostedOutlet />}>
          <Route path="*" element={<UnwrappedGenerationView {...props} />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}
/* Aliased so the JSX `<GenerationView>` swap in this file's test renders
   doesn't accidentally recurse on the host above. */
const UnwrappedGenerationView = GenerationView;
function HostedOutlet() {
  const ttsLifecycle = useTtsLifecycle();
  const ctx: LayoutContext = {
    showInfo: vi.fn(),
    showError: vi.fn(),
    pushToast: vi.fn(),
    ttsLifecycle,
    priorRoster: [],
    openFixCharacterAudio: vi.fn(),
  };
  return <Outlet context={ctx} />;
}

const streamGenerationMock = vi.fn();
const unloadAnalyzerSpy = vi.fn();
const loadSidecarSpy = vi.fn();
const unloadSidecarSpy = vi.fn();
const getOllamaHealthSpy = vi.fn();
const getSidecarHealthSpy = vi.fn();
const setChapterExcludedSpy = vi.fn();
const runAnalysisForChaptersSpy = vi.fn();
const pauseAnalysisSpy = vi.fn();
const getQaReportSpy = vi.fn();
const getBookBusySpy = vi.fn();

vi.mock('../lib/api', () => ({
  /* Never-resolving so the ChapterSegmentStrip useEffect doesn't flush a
     setError state update outside React's `act` after the test asserts. */
  api: {
    streamGeneration: (args: unknown) => {
      streamGenerationMock(args);
      return () => {};
    },
    getChapterAudio: vi.fn(() => new Promise(() => {})),
    /* Sidecar status pill polls this on mount. Resolve with a happy status
       so the pill renders the green variant without spamming console
       warnings during the test render. */
    getSidecarHealth: () => getSidecarHealthSpy(),
    /* useTtsLifecycle also polls /api/gpu/queue on the same tick.
       Stub to an empty queue so the "GPU busy · N waiting ·" pill prefix
       stays hidden in these tests. */
    getGpuQueueState: () => Promise.resolve({ queueDepth: 0, devices: [] }),
    /* useTtsLifecycle also polls the code-43 auto-revert trip status on the
       same tick (task 16/16.5, #2974) — resolve to null so no trip banner
       state lands, same pattern as getGpuQueueState above. */
    getGpuTripStatus: () => Promise.resolve(null),
    /* The Generate-screen Load TTS button checks analyzer health to decide
       whether to surface the auto-evict banner — wire a controllable stub
       so each test can simulate "analyzer loaded" vs "nothing to evict". */
    getOllamaHealth: () => getOllamaHealthSpy(),
    loadSidecar: () => loadSidecarSpy(),
    unloadSidecar: () => unloadSidecarSpy(),
    loadAnalyzer: () => Promise.resolve({ status: 'ready' }),
    unloadAnalyzer: () => {
      unloadAnalyzerSpy();
      return Promise.resolve({ status: 'unloaded' });
    },
    /* Drives the Include-in-book toggle. The handler always flips the
       flag first, then runs subset analysis on the un-exclude path. */
    setChapterExcluded: (bookId: string, chapterId: number, excluded: boolean) =>
      setChapterExcludedSpy(bookId, chapterId, excluded),
    runAnalysisForChapters: (
      manuscriptId: string,
      chapterIds: number[],
      opts?: Record<string, unknown>,
    ) => runAnalysisForChaptersSpy(manuscriptId, chapterIds, opts),
    /* fs-51 — QaReportCard's useQaReport hook fetches on mount and on the
       live chapter_complete refetch trigger under test below. */
    getQaReport: (bookId: string) => getQaReportSpy(bookId),
    /* #3774 — Cancel on an Include stops the server's subset job. */
    pauseAnalysis: (args: { manuscriptId: string }) => pauseAnalysisSpy(args),
    /* #3774 — which long jobs hold the book; Include is disabled while any does. */
    getBookBusy: (bookId: string) => getBookBusySpy(bookId),
  },
  /* Stub class so `instanceof AnalysisError` checks in production code
     don't throw "Right-hand side of instanceof is not callable". */
  AnalysisError: class AnalysisError extends Error {
    code: string;
    detail?: string;
    constructor(message: string, code = 'unknown', detail?: string) {
      super(message);
      this.code = code;
      this.detail = detail;
    }
  },
}));

/* #3774 — the include-rollback set is module-level; never let one test's pending
   rollback leak into the next. */
afterEach(() => {
  __resetIncludeRollbackPendingForTests();
});

beforeEach(() => {
  unloadAnalyzerSpy.mockReset();
  loadSidecarSpy.mockReset();
  unloadSidecarSpy.mockReset();
  getOllamaHealthSpy.mockReset();
  getSidecarHealthSpy.mockReset();
  setChapterExcludedSpy.mockReset();
  runAnalysisForChaptersSpy.mockReset();
  pauseAnalysisSpy.mockReset();
  pauseAnalysisSpy.mockResolvedValue(undefined);
  getQaReportSpy.mockReset();
  getQaReportSpy.mockResolvedValue(MOCK_QA_REPORT);
  getBookBusySpy.mockReset();
  getBookBusySpy.mockResolvedValue([]);
  vi.mocked(api.getChapterAudio).mockReset();
  vi.mocked(api.getChapterAudio).mockReturnValue(new Promise(() => {}));
  getOllamaHealthSpy.mockResolvedValue({
    status: 'reachable',
    url: '(test)',
    models: [],
    resident: [],
    modelResident: false,
  });
  getSidecarHealthSpy.mockResolvedValue({ status: 'reachable', url: '(test)', modelLoaded: false });
  loadSidecarSpy.mockResolvedValue({ status: 'ready' });
  unloadSidecarSpy.mockResolvedValue({ status: 'idle' });
  /* Default: setChapterExcluded resolves trivially and
     runAnalysisForChapters never resolves so tests that don't exercise
     the include path don't spuriously dispatch the merge actions. Tests
     that need a real flow override these in the body. */
  setChapterExcludedSpy.mockResolvedValue({ id: 0, title: '', slug: '', excluded: false });
  runAnalysisForChaptersSpy.mockReturnValue(new Promise(() => {}));
});

const characters: Character[] = [
  { id: 'narrator', name: 'Narrator', role: 'Narrator', color: 'narrator' },
  { id: 'marlow', name: 'Marlow', role: 'Empath', color: 'peach' },
];

const sentences: Sentence[] = [
  { id: 1, chapterId: 1, characterId: 'narrator', text: 'A long room.' }, // 3 words
  { id: 2, chapterId: 1, characterId: 'marlow', text: 'Hello there friend!' }, // 3 words
  { id: 3, chapterId: 1, characterId: 'marlow', text: 'How are you today on this fine evening?' }, // 8 words
  { id: 4, chapterId: 2, characterId: 'narrator', text: 'Elsewhere entirely.' }, // 2 words
];

const chapter1: Chapter = {
  id: 1,
  title: 'Chapter 1',
  duration: '00:49',
  state: 'done',
  progress: 1,
  characters: { narrator: 'done', marlow: 'done' },
};
const chapter2: Chapter = {
  id: 2,
  title: 'Chapter 2',
  duration: '00:00',
  state: 'queued',
  progress: 0,
  characters: { narrator: 'queued', marlow: 'queued' },
};

function makeStore() {
  const store = configureStore({
    reducer: {
      analysis: analysisSlice.reducer,
      ui: uiSlice.reducer,
      chapters: chaptersSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      changeLog: changeLogSlice.reducer,
      cast: castSlice.reducer,
      library: librarySlice.reducer,
      queue: queueSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      /* Account slice powers the engines-in-use selector that determines
         which engine pill(s) render in the Generate header. Defaults to
         the same Coqui modelKey the view receives so the existing button-
         routing assertions ("Load model (voice engine)") still find the pill. */
      account: accountSlice.reducer,
    },
  });
  store.dispatch(accountSlice.actions.setDefaultTtsModelKey('coqui-xtts-v2'));
  store.dispatch(chaptersSlice.actions.setChapters([chapter1, chapter2]));
  store.dispatch(
    manuscriptSlice.actions.hydrateFromAnalysis({
      bookId: 'b1',
      characters,
      chapters: [chapter1, chapter2],
      sentences,
    } as any),
  );
  return store;
}

function renderView() {
  const store = makeStore();
  const utils = render(
    <Provider store={store}>
      <HostedGenerationView
        chapters={[chapter1, chapter2]}
        characters={characters}
        paused
        title="the Coalfall Commission"
        bookId="b1"
        modelKey="coqui-xtts-v2"
        onRegenerate={() => {}}
        onRegenerateBook={() => {}}
        onRegenerateCharacterInChapter={() => {}}
        onPreview={() => {}}
      />
    </Provider>,
  );
  return { ...utils, store };
}

describe('GenerationView — scrolls to a chapter only when the URL names one (#4199)', () => {
  const chs: Chapter[] = [1, 2, 3, 5].map((id) => ({ ...chapter2, id, title: `Chapter ${id}` }));
  const scrollSpy = vi.fn();
  beforeEach(() => {
    scrollSpy.mockReset();
    Element.prototype.scrollIntoView = scrollSpy;
    /* Run the deferred frame synchronously so the assertion needn't race it. */
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 0;
    });
  });
  afterEach(() => vi.restoreAllMocks());
  /* null = the address names no chapter, which is what `openBook` stores. */
  function renderAt(entry: string, stageChapterId: number | null) {
    const store = makeStore();
    store.dispatch(chaptersSlice.actions.setChapters(chs));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    if (stageChapterId != null)
      store.dispatch(uiSlice.actions.setCurrentChapterId(stageChapterId));
    render(
      <Provider store={store}>
        <HostedGenerationView
          initialEntry={entry}
          chapters={chs}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }
  it('does not scroll on a plain load (no chapter named)', () => {
    renderAt('/books/b1/generate', null);
    expect(scrollSpy).not.toHaveBeenCalled();
  });
  it('scrolls to the named chapter on ?chapter=5', () => {
    renderAt('/books/b1/generate?chapter=5', 5);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.contexts[0]).toBe(document.getElementById('chapter-5'));
  });
  /* Mounts the view in a MemoryRouter whose navigate() the test can call, to
     edit the URL in place while Generate stays mounted. */
  function renderMounted(entry: string, stageChapterId: number | null) {
    const store = makeStore();
    store.dispatch(chaptersSlice.actions.setChapters(chs));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    if (stageChapterId != null)
      store.dispatch(uiSlice.actions.setCurrentChapterId(stageChapterId));
    let navigateTo: (to: string) => void = () => {};
    function NavGrab() {
      const navigate = useNavigate();
      navigateTo = (to) => navigate(to);
      return null;
    }
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={[entry]}>
          <NavGrab />
          <Routes>
            <Route element={<HostedOutlet />}>
              <Route
                path="*"
                element={
                  <UnwrappedGenerationView
                    chapters={chs}
                    characters={characters}
                    paused
                    title="the Coalfall Commission"
                    bookId="b1"
                    modelKey="coqui-xtts-v2"
                    onRegenerate={() => {}}
                    onRegenerateBook={() => {}}
                    onRegenerateCharacterInChapter={() => {}}
                    onPreview={() => {}}
                  />
                }
              />
            </Route>
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    return { store, navigateTo: (to: string) => act(() => navigateTo(to)) };
  }
  it('scrolls when ?chapter=3 is set in place on a mounted view', () => {
    const { store, navigateTo } = renderMounted('/books/b1/generate', null);
    expect(scrollSpy).not.toHaveBeenCalled();
    navigateTo('/books/b1/generate?chapter=3');
    act(() => {
      store.dispatch(uiSlice.actions.setCurrentChapterId(3));
    });
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.contexts[0]).toBe(document.getElementById('chapter-3'));
  });
  /* #4212 — a reload rehydrates the stage to the URL's chapter before the rows
     exist; the scroll must fire when they appear, once, not on every update. */
  it('scrolls once when the named chapter row appears after mount, not on later list updates', () => {
    const store = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(uiSlice.actions.setCurrentChapterId(5));
    const view = (list: Chapter[]) => (
      <Provider store={store}>
        <HostedGenerationView
          initialEntry="/books/b1/generate?chapter=5"
          chapters={list}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>
    );
    const { rerender } = render(view([]));
    expect(scrollSpy).not.toHaveBeenCalled();
    rerender(view(chs));
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.contexts[0]).toBe(document.getElementById('chapter-5'));
    rerender(view(chs.map((c) => ({ ...c }))));
    expect(scrollSpy).toHaveBeenCalledTimes(1);
  });
  /* Kills the ref reset: the ref still holds 3 from the first scroll, and
     hydrating ?chapter=3 does not change the stage id, so only the reset lets
     the re-navigation scroll again. */
  it('re-scrolls to chapter 3 when ?chapter=3 is dropped and then named again on a mounted view', () => {
    const { navigateTo } = renderMounted('/books/b1/generate?chapter=3', 3);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    navigateTo('/books/b1/generate');
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    navigateTo('/books/b1/generate?chapter=3');
    expect(scrollSpy).toHaveBeenCalledTimes(2);
  });
  /* Kills the once-only check and the ref write: the target row leaving the
     list and coming back re-runs the effect via `targetRowLoaded`, and only
     the ref stops a second scroll. */
  it('does not re-scroll when the target row leaves the list and comes back', () => {
    const store = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(uiSlice.actions.setCurrentChapterId(5));
    const view = (list: Chapter[]) => (
      <Provider store={store}>
        <HostedGenerationView
          initialEntry="/books/b1/generate?chapter=5"
          chapters={list}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>
    );
    const { rerender } = render(view(chs));
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    rerender(view(chs.filter((c) => c.id !== 5)));
    rerender(view(chs));
    expect(scrollSpy).toHaveBeenCalledTimes(1);
  });
  /* #4310 pass 2 D — the render that brings the new URL predates ReadyRoute's
     hydration of the stage, so the effect's first run pairs the new URL with
     the old stage chapter. */
  it('does not scroll to the old stage chapter when the URL is edited in place to a chapter with no row', () => {
    const { navigateTo } = renderMounted('/books/b1/generate', 3);
    navigateTo('/books/b1/generate?chapter=8');
    expect(scrollSpy).not.toHaveBeenCalled();
  });
  /* #4310 pass 3 E — the ref reset must fire whenever the URL's chapter is not
     the stage's (every in-place change), not only when the URL drops the
     param: chapter 8 has no row, so it never scrolls and never overwrites the
     ref, and only the reset lets the return to 5 scroll again. */
  it('re-scrolls to chapter 5 when a mounted ?chapter=5 visits a chapter with no row and returns', () => {
    const { store, navigateTo } = renderMounted('/books/b1/generate?chapter=5', 5);
    navigateTo('/books/b1/generate?chapter=8');
    act(() => {
      store.dispatch(uiSlice.actions.setCurrentChapterId(8));
    });
    navigateTo('/books/b1/generate?chapter=5');
    act(() => {
      store.dispatch(uiSlice.actions.setCurrentChapterId(5));
    });
    expect(scrollSpy).toHaveBeenCalledTimes(2);
    expect(scrollSpy.mock.contexts[0]).toBe(document.getElementById('chapter-5'));
    expect(scrollSpy.mock.contexts[1]).toBe(document.getElementById('chapter-5'));
  });
  it('does not scroll when a mounted ?chapter=5 is edited in place to a malformed value', () => {
    const { store, navigateTo } = renderMounted('/books/b1/generate?chapter=5', 5);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    scrollSpy.mockClear();
    navigateTo('/books/b1/generate?chapter=abc');
    /* ReadyRoute reads a non-numeric ?chapter= as none named (null). */
    act(() => {
      store.dispatch(
        uiSlice.actions.hydrateFromUrl({
          kind: 'ready',
          bookId: 'b1',
          view: 'generate',
          currentChapterId: null,
          openProfileId: null,
        }),
      );
    });
    expect(scrollSpy).not.toHaveBeenCalled();
  });
});

describe('GenerationView — prosody toggle removed (#1100)', () => {
  it('does not render the live-expressive-delivery prosody toggle', () => {
    renderView();
    expect(screen.queryByText(/expressive delivery/i)).toBeNull();
  });
});

describe('GenerationView — chapter & character metadata (regression for screenshot bug)', () => {
  beforeEach(() => {
    /* paused=true so the streamGeneration effect short-circuits */
  });

  it('shows manuscript-derived word/line/speaker counts under each chapter title', () => {
    renderView();
    /* Chapter 1: 1 narrator sentence (3 words) + 2 marlow sentences (3 + 8 = 11 words)
       → 14 words, 3 lines, 2 speakers */
    expect(screen.getByText(/14 words · 3 lines · 2 speakers/)).toBeInTheDocument();
    /* Chapter 2: 1 narrator sentence (2 words) → 2 words, 1 line, 1 speaker */
    expect(screen.getByText(/2 words · 1 line · 1 speaker/)).toBeInTheDocument();
  });

  it('renders per-character line + word counts next to each character in the expanded chapter row', () => {
    renderView();
    /* The chapter row toggle is the first button containing "CH 01". */
    fireEvent.click(screen.getByText('Chapter 1'));
    expect(screen.getByText(/1 line · 3 words/)).toBeInTheDocument(); // narrator in ch 1
    expect(screen.getByText(/2 lines · 11 words/)).toBeInTheDocument(); // marlow in ch 1
  });

  it('regenerate-in-chapter button stays visible + 44px on touch (fe-5)', () => {
    renderView();
    // Chapters render collapsed; expand Chapter 1 so the per-character rows
    // (and their regenerate buttons) mount — mirrors the sibling test above.
    fireEvent.click(screen.getByText('Chapter 1'));
    // The regenerate buttons are labelled `Regenerate {name} in this chapter`.
    const btn = screen.getAllByRole('button', { name: /Regenerate .+ in this chapter/i })[0];
    // Touch fallback: base opacity-100 + the fine-pointer-gated hide (mouse only),
    // NOT the old sm: width-proxy that hid the action on tablets.
    expect(btn).toHaveClass('opacity-100');
    expect(btn).toHaveClass('fine-pointer:opacity-0');
    expect(btn).toHaveClass('fine-pointer:group-hover:opacity-100');
    expect(btn.className).not.toContain('sm:opacity-0');
    // WCAG 2.5.5: keep the 44px target on touch; mouse shrinks via fine-pointer.
    expect(btn).toHaveClass('min-w-[44px]');
    expect(btn).toHaveClass('min-h-[44px]');
    expect(btn).toHaveClass('fine-pointer:w-7');
    expect(btn).toHaveClass('fine-pointer:h-7');
  });

  it('reports overall progress including Done chapters with no totalLines (the 4 % bug)', () => {
    /* Chapter 1 done (progress 1, 3 sentences in the manuscript), Chapter 2
       queued (progress 0, 1 sentence). Weighted by manuscript sentence count:
       (1 * 3 + 0 * 1) / (3 + 1) = 75 %. Pre-fix it would have shown 0 %
       because both chapters lacked the SSE-supplied totalLines. */
    renderView();
    expect(screen.getByText('75%')).toBeInTheDocument();
  });
});

describe('GenerationView — #3440 step 4: aliased sentences join drifted attribution ids to their cast row', () => {
  /* A book hydrated from book-state keys chapter rows by the CANONICAL cast id
     (the_torment) while the manuscript sentences still carry the RAW
     attribution id (the-torment). The chapters slice carries
     characterIdAliases: { 'the-torment': 'the_torment' } from the same
     hydrate. Without the alias rewrite the per-character stat lookup misses
     (stat undefined → no "N lines · M words" span) and the drifted row shows
     nothing. With it, the three maps key by the_torment and the row finds its
     3 lines. */
  const driftedCast: Character[] = [
    { id: 'the_torment', name: 'The Torment', role: 'main', color: 'magenta' },
    { id: 'narrator', name: 'Narrator', role: 'Narrator', color: 'narrator' },
  ];

  /* 3 lines for the drifted character (raw the-torment) + 1 narrator line,
     all in chapter 1 → 9 + 3 = 12 words. */
  const driftedSentences: Sentence[] = [
    { id: 1, chapterId: 1, characterId: 'the-torment', text: 'One two three.' }, // 3 words
    { id: 2, chapterId: 1, characterId: 'the-torment', text: 'Four five six.' }, // 3 words
    { id: 3, chapterId: 1, characterId: 'the-torment', text: 'Seven eight nine.' }, // 3 words
    { id: 4, chapterId: 1, characterId: 'narrator', text: 'Hello there friend!' }, // 3 words
  ];

  /* Row keyed by the CANONICAL id the_torment — the drifted character's
     lines only join it once the alias rewrite runs. */
  const driftedChapter: Chapter = {
    id: 1,
    title: 'Chapter 1',
    duration: '00:30',
    state: 'done',
    progress: 1,
    characters: { the_torment: 'done', narrator: 'done' },
  };

  /* Raw-keyed chapter + cast for the no-aliases regression: the row key and
     the sentence id are the same raw string, so they match directly with no
     alias map — exactly as before #3440 step 4. */
  const rawCast: Character[] = [
    { id: 'the-torment', name: 'The Torment', role: 'main', color: 'magenta' },
    { id: 'narrator', name: 'Narrator', role: 'Narrator', color: 'narrator' },
  ];
  const rawChapter: Chapter = {
    id: 1,
    title: 'Chapter 1',
    duration: '00:30',
    state: 'done',
    progress: 1,
    characters: { 'the-torment': 'done', narrator: 'done' },
  };

  function makeAliasStore(
    chapters: Chapter[],
    cast: Character[],
    sents: Sentence[],
    aliases: Record<string, string>,
  ) {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        account: accountSlice.reducer,
      },
      preloadedState: {
        chapters: {
          chapters: [],
          lastError: null,
          generationStartedAt: null,
          lastTickAt: null,
          currentBookId: null,
          activeStreams: {},
          scoringProgress: {},
          renderedSpeakersByChapter: {},
          renderedTextByChapter: {},
          characterIdAliases: aliases,
          paragraphsMergedChapterIds: [],
        },
      },
    });
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('coqui-xtts-v2'));
    store.dispatch(chaptersSlice.actions.setChapters(chapters));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters: cast,
        chapters,
        sentences: sents,
      } as any),
    );
    return store;
  }

  function renderAliasView(
    chapters: Chapter[],
    cast: Character[],
    sents: Sentence[],
    aliases: Record<string, string>,
  ) {
    const store = makeAliasStore(chapters, cast, sents, aliases);
    const utils = render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={chapters}
          characters={cast}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    return { ...utils, store };
  }

  it('joins raw the-torment sentence ids to the canonical the_torment row via the alias map', () => {
    renderAliasView([driftedChapter], driftedCast, driftedSentences, {
      'the-torment': 'the_torment',
    });
    fireEvent.click(screen.getByText('Chapter 1'));
    /* The row is keyed the_torment; the 3 manuscript lines carry the raw
       the-torment. The alias rewrite feeds them to the stat builder keyed by
       the_torment, so the lookup hits: 3 lines · 9 words. */
    expect(screen.getByText(/3 lines · 9 words/)).toBeInTheDocument();
    /* narrator already matches its canonical key — no alias needed, renders
       exactly as before. */
    expect(screen.getByText(/1 line · 3 words/)).toBeInTheDocument();
  });

  it('renders raw-keyed rows exactly as before when there are no aliases', () => {
    renderAliasView([rawChapter], rawCast, driftedSentences, {});
    fireEvent.click(screen.getByText('Chapter 1'));
    /* No alias map → sentences keep their raw ids, the row is keyed by the
       same raw ids, and the lookup hits directly. Identical to pre-step-4
       behaviour. */
    expect(screen.getByText(/3 lines · 9 words/)).toBeInTheDocument();
    expect(screen.getByText(/1 line · 3 words/)).toBeInTheDocument();
  });
});

describe('GenerationView — counters exclude ignored chapters (regression)', () => {
  /* Pre-fix the header counter and the "lines synthesised" sub-counter
     used `chapters.length` / iterated all chapters, so an excluded
     chapter inflated the denominator. An 8-of-10-done book with 2
     excluded chapters would have shown "8 of 10" forever and never
     reached the all-complete state visible in the header copy. */
  it('reports counters using only non-excluded chapters', () => {
    const ch1Done: Chapter = { ...chapter1 };
    const ch2Queued: Chapter = { ...chapter2 };
    const ch3Excluded: Chapter = {
      id: 3,
      title: 'Chapter 3',
      duration: '00:00',
      state: 'queued',
      progress: 0,
      excluded: true,
      characters: { narrator: 'queued' },
    };
    /* Chapter 3 contributes 2 manuscript sentences; pre-fix those lines
       would have leaked into the "lines synthesised" denominator. */
    const ch3Sentences: Sentence[] = [
      { id: 100, chapterId: 3, characterId: 'narrator', text: 'excluded one.' },
      { id: 101, chapterId: 3, characterId: 'narrator', text: 'excluded two.' },
    ];
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([ch1Done, ch2Queued, ch3Excluded]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [ch1Done, ch2Queued, ch3Excluded],
        sentences: [...sentences, ...ch3Sentences],
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[ch1Done, ch2Queued, ch3Excluded]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );

    /* 1 of the 2 active chapters is done. Pre-fix: "1 of 3". */
    expect(screen.getByText(/1 of 2 chapters complete/)).toBeInTheDocument();
    /* Manuscript-derived lines: ch1=3 sentences (done → all 3 sung),
       ch2=1 sentence (queued → 0 sung), ch3 excluded → not counted.
       Pre-fix denominator would have been 6 (3+1+2). The "done" number
       lives in its own <span>, so match the surrounding text only and
       inspect the paragraph for the complete readout. */
    const linesNode = screen.getByText(/of 4 lines synthesised/);
    expect(linesNode.textContent).toMatch(/3\s+of 4 lines synthesised/);
  });

  it('shows "Verifying speech…" on a chapter in the ASR verifying phase', () => {
    const verifying: Chapter = {
      ...chapter1,
      state: 'in_progress',
      phase: 'verifying',
      progress: 0.99,
    };
    const ch2Queued: Chapter = { ...chapter2 };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([verifying, ch2Queued]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [verifying, ch2Queued],
        sentences,
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[verifying, ch2Queued]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    // Rendered in BOTH the row pill and the live caption.
    expect(screen.getAllByText('Verifying speech…')).toHaveLength(2);
    // The frozen synthesising caption must NOT show for the verifying row.
    expect(screen.queryByText(/Synthesising/)).not.toBeInTheDocument();
  });

  it('shows the recovering caption on a chapter in the recovering phase', () => {
    const recovering: Chapter = {
      ...chapter1,
      state: 'in_progress',
      phase: 'recovering',
      progress: 0.9,
    };
    const ch2Queued: Chapter = { ...chapter2 };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([recovering, ch2Queued]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [recovering, ch2Queued],
        sentences,
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[recovering, ch2Queued]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    expect(screen.getByText('Recovering — restarting voice engine…')).toBeInTheDocument();
    // The frozen synthesising caption must NOT show for the recovering row.
    expect(screen.queryByText(/Synthesising/)).not.toBeInTheDocument();
  });

  it('shows the preparing-voice caption, resolving the character name via findChar (#1813)', () => {
    const preparingVoice: Chapter = {
      ...chapter1,
      state: 'in_progress',
      phase: 'preparing-voice',
      preparingVoiceCharacterId: 'marlow',
      progress: 0.4,
    };
    const ch2Queued: Chapter = { ...chapter2 };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([preparingVoice, ch2Queued]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [preparingVoice, ch2Queued],
        sentences,
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[preparingVoice, ch2Queued]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    // Row pill.
    expect(screen.getByText('Preparing voice…')).toBeInTheDocument();
    // Live caption names the character, resolved via findChar.
    expect(screen.getByText('Preparing voice — Marlow…')).toBeInTheDocument();
    // The frozen synthesising caption must NOT show for the preparing-voice row.
    expect(screen.queryByText(/Synthesising/)).not.toBeInTheDocument();
  });

  it('suppresses the stale "Active:" line when a chapter is in the verifying phase', () => {
    const verifying: Chapter = {
      ...chapter1,
      state: 'in_progress',
      phase: 'verifying',
      progress: 0.99,
    };
    const ch2Queued: Chapter = { ...chapter2 };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([verifying, ch2Queued]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [verifying, ch2Queued],
        sentences,
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[verifying, ch2Queued]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    // Expand the verifying chapter row (its title is "Chapter 1").
    fireEvent.click(screen.getByText('Chapter 1'));
    expect(screen.queryByText(/Active:/)).not.toBeInTheDocument();
  });
});

describe('GenerationView — early-tick render guards (regression)', () => {
  it('does not render a stray "0" in the expanded row when currentLine is 0 at the start of a run', () => {
    /* Regression: `chapter.currentLine && (...)` short-circuits with `0`,
       and React renders `0` as the literal text "0". When generation
       has just kicked off (in_progress, no useful currentLine yet),
       the expanded row briefly shows a stray "0" near the left edge. */
    const live: Chapter = {
      id: 1,
      title: 'Chapter 1',
      duration: '00:00',
      state: 'in_progress',
      progress: 0.01,
      currentLine: 0,
      totalLines: 200,
      characters: { narrator: 'in_progress', marlow: 'queued' },
    };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([live]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [live],
        sentences,
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[live]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByText('Chapter 1'));
    /* The leak is a bare `{0}` rendered as a direct child of the
       expanded chapter card (a sibling of the per-character rows).
       Scope the assertion to the chapter card so legitimate "0" Stat
       counters in the page header (Completed/Failed) don't trip it. */
    const card = screen.getByText('Chapter 1').closest('.rounded-3xl');
    expect(card).not.toBeNull();
    const stray = Array.from(card!.querySelectorAll('*')).filter(
      (el) => el.children.length === 0 && el.textContent === '0',
    );
    expect(stray).toHaveLength(0);
  });
});

describe('GenerationView — per-character progress is derived from the manuscript (false-Done regression)', () => {
  /* The bug: by line 13 of an 82-line chapter every cast member had spoken
     at least once, the slice flipped previously-active speakers to `done`,
     and the expanded chapter row showed three full-green "Done" bars while
     synthesis was still 16% through. Fix derives per-character "lines
     synthesised" from manuscript line positions + chapter.currentLine. */

  const cast: Character[] = [
    { id: 'narrator', name: 'Narrator', role: 'Narrator', color: 'narrator' },
    { id: 'marlow', name: 'Marlow', role: 'Empath', color: 'peach' },
    { id: 'nim', name: 'Nim', role: 'Goblin', color: 'magenta' },
    { id: 'oduvan', name: 'Oduvan', role: 'Physician', color: 'violet' },
  ];

  /* Day-One-shaped chapter: narrator dominates, the other three each speak
     once before line 13 AND have lines still to come after it — so at
     currentLine=13 marlow/nim/oduvan should each show fractional progress,
     not "Done". Pre-fix the slice would have marked all three "done" the
     moment the next speaker took over. */
  const dayOne: Sentence[] = [
    { id: 1, chapterId: 2, characterId: 'narrator', text: 'open' },
    { id: 2, chapterId: 2, characterId: 'narrator', text: 'b' },
    { id: 3, chapterId: 2, characterId: 'marlow', text: 'k1' },
    { id: 4, chapterId: 2, characterId: 'narrator', text: 'c' },
    { id: 5, chapterId: 2, characterId: 'nim', text: 'r1' },
    { id: 6, chapterId: 2, characterId: 'narrator', text: 'd' },
    { id: 7, chapterId: 2, characterId: 'oduvan', text: 'e1' },
    { id: 8, chapterId: 2, characterId: 'narrator', text: 'e' },
    { id: 9, chapterId: 2, characterId: 'narrator', text: 'f' },
    { id: 10, chapterId: 2, characterId: 'narrator', text: 'g' },
    { id: 11, chapterId: 2, characterId: 'narrator', text: 'h' },
    { id: 12, chapterId: 2, characterId: 'narrator', text: 'i' },
    { id: 13, chapterId: 2, characterId: 'narrator', text: 'j (current)' },
    /* Each non-narrator has at least one line still ahead of line 13 so
       they appear as partial progress, not "Done". */
    { id: 14, chapterId: 2, characterId: 'marlow', text: 'k2' },
    { id: 15, chapterId: 2, characterId: 'oduvan', text: 'e2' },
    { id: 16, chapterId: 2, characterId: 'nim', text: 'r2' },
    { id: 17, chapterId: 2, characterId: 'marlow', text: 'k3' },
    { id: 18, chapterId: 2, characterId: 'oduvan', text: 'e3' },
    { id: 19, chapterId: 2, characterId: 'oduvan', text: 'e4' },
    { id: 20, chapterId: 2, characterId: 'narrator', text: 'closer' },
  ];

  function renderScenario(characterStatuses?: Chapter['characters']) {
    const liveChapter: Chapter = {
      id: 2,
      title: 'DAY ONE',
      duration: '00:00',
      state: 'in_progress',
      progress: 13 / 20,
      currentLine: 13,
      totalLines: 20,
      /* Slice state mirrors what applyGenerationTick produces after the fix:
         narrator is the active speaker, everyone who's spoken before is
         back at 'queued'. Pre-fix they'd all have been 'done' here. */
      characters: characterStatuses ?? {
        narrator: 'in_progress',
        marlow: 'queued',
        nim: 'queued',
        oduvan: 'queued',
      },
    };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([liveChapter]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters: cast,
        chapters: [liveChapter],
        sentences: dayOne,
      } as any),
    );
    return render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[liveChapter]}
          characters={cast}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('shows the active speaker as Generating with their real X/Y count, not a full-green Done bar', () => {
    renderScenario();
    fireEvent.click(screen.getByText('DAY ONE'));
    /* Narrator owns 11 of 20 lines (positions 1, 2, 4, 6, 8, 9, 10, 11, 12,
       13, 20); at currentLine=13 they've sung 10 of those 11. The label
       should reflect that, not "Done". */
    expect(screen.getByText('10/11')).toBeInTheDocument();
  });

  it('shows partial progress for non-active speakers with lines still ahead, not a false "Done"', () => {
    renderScenario();
    fireEvent.click(screen.getByText('DAY ONE'));
    /* Marlow: positions [3, 14, 17] → 1 of 3 done by line 13. */
    expect(screen.getByText('1/3 done')).toBeInTheDocument();
    /* Ro: positions [5, 16] → 1 of 2 done. */
    expect(screen.getByText('1/2 done')).toBeInTheDocument();
    /* Oduvan: positions [7, 15, 18, 19] → 1 of 4 done. */
    expect(screen.getByText('1/4 done')).toBeInTheDocument();
    /* The lie was the full-green "Done" bar for any of these three. */
    expect(screen.queryByText(/^Done$/)).not.toBeInTheDocument();
  });

  it('resets per-character rows when regenerating, ignoring stale "done" statuses', () => {
    /* Regenerate-of-a-rendered-chapter case: a hydrate re-seeded every cast
       member as 'done' from the on-disk audio, and applyGenerationTick has so
       far only un-done'd the live narrator. The rows must still derive from
       currentLine=13 + positions, not the stale 'done' — marlow/nim/oduvan show
       fractional progress, never a full-green "Done". */
    renderScenario({ narrator: 'in_progress', marlow: 'done', nim: 'done', oduvan: 'done' });
    fireEvent.click(screen.getByText('DAY ONE'));
    expect(screen.getByText('1/3 done')).toBeInTheDocument();
    expect(screen.getByText('1/2 done')).toBeInTheDocument();
    expect(screen.getByText('1/4 done')).toBeInTheDocument();
    /* No row may render the bare "Done" label while the chapter is mid-regen. */
    expect(screen.queryByText(/^Done$/)).not.toBeInTheDocument();
  });
});

describe('GenerationView — heartbeat / stalled state', () => {
  it('shows the amber Stalled pill and banner when no tick has landed within STALL_THRESHOLD_MS', () => {
    /* Anchor wall-clock at a known instant so the gap between
       `lastTickAt` (set by the tick reducer) and the view's `Date.now()` call
       is deterministic. Fake timers without a setSystemTime would freeze
       Date.now to the test-runner default, which is also fine — but
       setSystemTime makes the 60s leap explicit. */
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-13T15:00:00Z'));

    const live: Chapter = {
      id: 1,
      title: 'Chapter 1',
      duration: '00:00',
      state: 'in_progress',
      progress: 0.5,
      currentLine: 50,
      totalLines: 100,
      characters: { narrator: 'in_progress', marlow: 'queued' },
    };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([live]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [live],
        sentences,
      } as any),
    );
    /* Drive a real progress tick so the slice writes lastTickAt = Date.now()
       at the anchored instant. Then advance the clock by 60s and render —
       the view computes `stalled = Date.now() - lastTickAt > 30_000`. */
    store.dispatch(
      chaptersSlice.actions.applyGenerationTick({
        type: 'progress',
        chapterId: 1,
        characterId: 'narrator',
        progress: 0.5,
        currentLine: 50,
        totalLines: 100,
      } as any),
    );
    vi.setSystemTime(new Date('2026-05-13T15:01:00Z'));

    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[live]}
          characters={characters}
          paused={false}
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );

    /* The stalled banner copy is the load-bearing assertion — it's what
       answers "is it failed miserably or doing something?". The body now sets
       the expectation that batched synthesis (plan 112) can run a while between
       updates, so the user doesn't read a long batch as a hang. */
    expect(screen.getByText(/Worker has gone quiet/)).toBeInTheDocument();
    expect(screen.getByText(/synthesising a batch of lines/)).toBeInTheDocument();
    /* And the in-progress chapter row swaps its peach "Generating" pill for
       a warning "Stalled" pill. */
    expect(screen.getAllByText('Stalled').length).toBeGreaterThan(0);

    vi.useRealTimers();
  });
});

describe('GenerationView — activity sidebar', () => {
  it('renders generation-related change-log events in the sidebar', () => {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([chapter1, chapter2]));
    /* Replace the default seed with a single system event so the assertion
       is unambiguous. */
    store.dispatch(
      changeLogSlice.actions.hydrateFromBookState([
        {
          id: 1,
          at: new Date().toISOString(),
          ts: 'Just now',
          date: 'today',
          type: 'chapter_complete',
          title: 'Chapter 1 complete',
          note: 'Finished synthesising "Chapter 1".',
          actor: 'system',
          chapterId: 1,
        },
      ]),
    );

    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[chapter1, chapter2]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );

    expect(screen.getByText('Activity')).toBeInTheDocument();
    /* The event's title is rendered inside the sidebar row. */
    expect(screen.getByText('Chapter 1 complete')).toBeInTheDocument();
  });
});

describe('GenerationView — fs-51 QA report card', () => {
  it('names the characters needing a re-render from the cast (#3680 pass 1: the Generate mount is wired)', async () => {
    getQaReportSpy.mockResolvedValue({
      ...MOCK_QA_REPORT,
      voiceDrift: { ...MOCK_QA_REPORT.voiceDrift, charactersNeedingRerender: ['marlow'] },
    });
    const { store } = renderView();
    act(() => {
      store.dispatch(castActions.hydrateCharacters(characters));
    });
    const listing = await screen.findByTestId('qa-needs-rerender');
    expect(listing).toHaveTextContent('Needs re-render: Marlow.');
  });

  it('refetches the QA report when a chapter completes', async () => {
    const { store } = renderView();

    await screen.findByText(/quality gate/i);
    expect(getQaReportSpy).toHaveBeenCalledTimes(1);

    /* Mirrors the real event shape appended by the generation-stream
       runner (see buildChapterCompleteEvent / ACTIVITY_FEED_TYPES) —
       a live chapter_complete entry landing in this book's activity feed. */
    act(() => {
      store.dispatch(
        changeLogSlice.actions.appendLogEvent({
          id: Date.now(),
          at: new Date().toISOString(),
          ts: 'Just now',
          date: 'today',
          type: 'chapter_complete',
          title: 'Chapter 1 complete',
          note: 'Finished synthesising "Chapter 1".',
          actor: 'system',
          chapterId: 1,
        }),
      );
    });

    await waitFor(() => expect(getQaReportSpy).toHaveBeenCalledTimes(2));
  });

  it('refetches the QA report when a generation run completes', async () => {
    const { store } = renderView();

    await screen.findByText(/quality gate/i);
    expect(getQaReportSpy).toHaveBeenCalledTimes(1);

    /* Mirrors the real event shape the generation-stream middleware actually
       dispatches today (see buildGenerationRunCompleteEvent) — chapter_complete
       is no longer fired per-chapter during a live run; completions roll up
       into a single generation_run_complete event on pause/drain. */
    act(() => {
      store.dispatch(
        changeLogSlice.actions.appendLogEvent({
          id: Date.now(),
          at: new Date().toISOString(),
          ts: 'Just now',
          date: 'today',
          type: 'generation_run_complete',
          title: 'Generated 1 chapter',
          note: 'Chapter 1.',
          actor: 'system',
          chapterId: 1,
        }),
      );
    });

    await waitFor(() => expect(getQaReportSpy).toHaveBeenCalledTimes(2));
  });

  it('refetches the QA report when a background voice-match scoring pass completes', async () => {
    const { store } = renderView();

    await screen.findByText(/quality gate/i);
    expect(getQaReportSpy).toHaveBeenCalledTimes(1);

    /* Mirrors the real event shape appended by the generation-stream runner
       (see buildScoringCompleteEvent / ACTIVITY_FEED_TYPES) — a live
       scoring_complete entry landing in this book's activity feed once the
       srv-36 background scoreBook pass finishes. */
    act(() => {
      store.dispatch(
        changeLogSlice.actions.appendLogEvent({
          id: Date.now(),
          at: new Date().toISOString(),
          ts: 'Just now',
          date: 'today',
          type: 'scoring_complete',
          title: 'Voice-match scoring complete',
          note: '0 mismatches found.',
          actor: 'system',
        }),
      );
    });

    await waitFor(() => expect(getQaReportSpy).toHaveBeenCalledTimes(2));
  });
});

describe('GenerationView — header action once the run is complete', () => {
  /* Regression for "Resume" sticking around at 7/7 100 %. When every chapter
     is `done`, Pause/Resume has nothing to act on — the button flips to a
     Regenerate entry-point that opens the existing modal. */
  it('replaces Pause/Resume with a book-level Regenerate when every chapter is done', () => {
    const allDone1: Chapter = { ...chapter1 };
    const allDone2: Chapter = {
      ...chapter2,
      state: 'done',
      progress: 1,
      duration: '00:42',
      characters: { narrator: 'done', marlow: 'done' },
    };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([allDone1, allDone2]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [allDone1, allDone2],
        sentences,
      } as any),
    );

    const onRegenerateBook = vi.fn();
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[allDone1, allDone2]}
          characters={characters}
          paused={false}
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"          onRegenerate={() => {}}
          onRegenerateBook={onRegenerateBook}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );

    /* The old per-book Pause/Resume TOGGLE (plan 102 moved queue-global pause
       to the queue modal) must stay gone — match the EXACT label so fe-17's
       separate "Resume generation" enqueue button doesn't trip this guard. */
    expect(screen.queryByRole('button', { name: /^(Pause|Resume)$/ })).not.toBeInTheDocument();
    const regen = screen.getByRole('button', { name: /^Regenerate$/ });
    fireEvent.click(regen);
    /* The view never picks a "current" chapter from a fully-drained queue — it
       delegates to the route, which opens the modal at chapter 1 with
       scope='forward'. The view's contract is to fire the book-level callback. */
    expect(onRegenerateBook).toHaveBeenCalledTimes(1);
  });

  it('renders the View queue CTA in the header while work is queued (plan 102)', () => {
    /* Wave 4a moved Pause/Resume out of the Generate view into the queue
       modal — what used to be the Pause/Resume slot is now occupied by a
       "View queue" button that opens the modal. The book-level Regenerate
       still shows up when allComplete is true (separate test above). */
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters([chapter1, chapter2]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [chapter1, chapter2],
        sentences,
      } as any),
    );

    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[chapter1, chapter2]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );

    /* The old per-book Pause/Resume TOGGLE (plan 102 moved queue-global pause
       to the queue modal) must stay gone — match the EXACT label so fe-17's
       separate "Resume generation" enqueue button doesn't trip this guard. */
    expect(screen.queryByRole('button', { name: /^(Pause|Resume)$/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('generation-view-queue')).toBeInTheDocument();
  });
});

/* Plan 102 Wave 4a — the "Reverse local-analyzer guard on Resume" suite
   that used to live here covered the per-view Resume button which is now
   in the queue modal. Wave 4b adds the equivalent guard test to the
   QueueModal pause/resume control where the affordance lives now. */

/* (plan 111 wave 3) The "regenerateChapter opens the SSE with a spec" path no
   longer lives in the middleware — regen now enqueues and the queue dispatcher
   is the sole stream-opener. That behaviour + the Pause/Resume no-replay
   regression are covered by queue-dispatcher-middleware.test.ts (same-book
   open, no double-claim, no-loop) and generation-stream-runner.test.ts. */

describe('GenerationView — TTS Load button auto-evicts the analyzer', () => {
  /* This is the headline UX guarantee of the button-driven model lifecycle:
     loading TTS frees VRAM from the analyzer first, with a banner so the
     user knows the swap happened. Without it, on an 8 GB GPU the analyzer
     (qwen3.5:4b ~3 GB) + XTTS (~3 GB) + headroom would OOM. */

  async function findLoadTtsButton() {
    /* Initial /api/sidecar/health probe runs on mount; once it resolves
       to modelLoaded:false the pill flips from "loading" to "idle" and
       the button label becomes "Load model". */
    return screen.findByRole('button', { name: /load model \(voice engine\)/i });
  }

  it('calls unloadAnalyzer before loadSidecar when the analyzer was loaded', async () => {
    /* modelResident is the truth: pulled-but-not-resident shouldn't fire
       the banner. /api/ps says qwen3.5:4b is in VRAM right now. */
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
    const loadBtn = await findLoadTtsButton();
    fireEvent.click(loadBtn);

    /* unloadAnalyzer must run before loadSidecar — otherwise both models
       briefly share VRAM and the GPU OOMs on a tight box. */
    await new Promise((r) => setTimeout(r, 0));
    expect(unloadAnalyzerSpy).toHaveBeenCalled();
    expect(loadSidecarSpy).toHaveBeenCalled();
    expect(unloadAnalyzerSpy.mock.invocationCallOrder[0]).toBeLessThan(
      loadSidecarSpy.mock.invocationCallOrder[0],
    );
    /* The "Analyzer unloaded to free VRAM" banner itself now renders globally
       under the top bar via <TtsNoticeBanner> (layout.tsx), not in this view —
       its render is covered by tts-notice-banner.test.tsx and the eviction
       state by use-tts-lifecycle.test.ts. */
  });

  it('does not surface the banner when the analyzer had no model loaded', async () => {
    /* Pulled-but-not-resident is the case that the OLD check (`models.length > 0`)
       got wrong — it fired the banner for a model that was never warmed.
       modelResident:false guards against that lie. */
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
    const loadBtn = await findLoadTtsButton();
    fireEvent.click(loadBtn);

    await new Promise((r) => setTimeout(r, 0));
    expect(loadSidecarSpy).toHaveBeenCalled();
    expect(screen.queryByText(/Analyzer unloaded to free VRAM/i)).not.toBeInTheDocument();
  });

  it('calls unloadSidecar when the user clicks Stop', async () => {
    getSidecarHealthSpy.mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      modelLoaded: true,
    });

    renderView();
    /* Pill state should be "ready" → button reads "Stop". */
    const stopBtn = await screen.findByRole('button', { name: /stop \(voice engine\)/i });
    fireEvent.click(stopBtn);

    await new Promise((r) => setTimeout(r, 0));
    expect(unloadSidecarSpy).toHaveBeenCalledTimes(1);
  });

  /* Regression: a /load error (5xx {status:'error', error:'…'} — weights
     missing, DeepSpeed init crash, 90s timeout — or a fetch throw) used to be
     silently discarded; the pill flipped back to "Load model" with no signal.
     The fix surfaces the daemon's error string. The error STRING now renders
     in the GLOBAL <TtsNoticeBanner> (layout.tsx) — its render is pinned by
     tts-notice-banner.test.tsx and the loadErrorNotice STATE by
     use-tts-lifecycle.test.ts. From this view (rendered without the layout)
     we assert the click attempts the load and the pill doesn't WEDGE in
     "loading" — it reverts to the idle "Load model". */
  it('attempts the load and reverts the pill to idle when loadSidecar resolves with status:error', async () => {
    loadSidecarSpy.mockResolvedValue({
      status: 'error',
      error: 'Sidecar /load returned 500: weights missing',
    });

    renderView();
    const loadBtn = await findLoadTtsButton();
    fireEvent.click(loadBtn);

    /* Pill must not wedge in "loading" — it returns to "Load model" once the
       error lands (by which point loadSidecar has resolved). */
    expect(await findLoadTtsButton()).toBeInTheDocument();
    expect(loadSidecarSpy).toHaveBeenCalled();
  });

  it('attempts the load and reverts the pill to idle when loadSidecar throws', async () => {
    loadSidecarSpy.mockRejectedValue(new Error('Failed to fetch'));

    renderView();
    const loadBtn = await findLoadTtsButton();
    fireEvent.click(loadBtn);

    expect(await findLoadTtsButton()).toBeInTheDocument();
    expect(loadSidecarSpy).toHaveBeenCalled();
  });
});

describe('GenerationView — engine drift detection (plan 35)', () => {
  /* When a chapter's recorded `audioModelKey` differs from the project's
     current `modelKey`, the row surfaces a drift caption and the view
     summarises across all chapters with a top-of-view banner. Drift is
     symmetric — switching engines exposes whichever side is now stale. */

  function renderWithChapters(
    chapters: Chapter[],
    modelKey: TtsModelKey,
    customCharacters: Character[] = characters,
  ): void {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters(chapters));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters: customCharacters,
        chapters,
        sentences,
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={chapters}
          characters={customCharacters}
          paused
          title="Drift Fixture"
          bookId="b1"
          modelKey={modelKey}
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('no banner and no row caption when every done chapter matches the active engine', () => {
    const ch1: Chapter = {
      ...chapter1,
      audioModelKey: 'kokoro-v1',
    };
    renderWithChapters([ch1, chapter2], 'kokoro-v1');
    /* Banner copy is unique to the drift surface — its absence here is
       the load-bearing assertion. */
    expect(screen.queryByText(/generated with a different engine/i)).toBeNull();
    expect(screen.queryByText(/Generated with .* · current engine is/i)).toBeNull();
  });

  it("surfaces a per-row drift caption when a done chapter's audioModelKey differs from the active engine", () => {
    const drifted: Chapter = {
      ...chapter1,
      audioModelKey: 'coqui-xtts-v2',
    };
    renderWithChapters([drifted, chapter2], 'kokoro-v1');
    expect(
      screen.getByText(/Generated with Coqui XTTS v2 · current engine is Kokoro v1/i),
    ).toBeTruthy();
  });

  it('top-of-view banner counts every drifted done chapter', () => {
    const drifted1: Chapter = { ...chapter1, audioModelKey: 'coqui-xtts-v2' };
    const drifted2: Chapter = {
      id: 3,
      title: 'Chapter 3',
      duration: '01:23',
      state: 'done',
      progress: 1,
      characters: { narrator: 'done' },
      audioModelKey: 'coqui-xtts-v2',
    };
    renderWithChapters([drifted1, drifted2, chapter2], 'kokoro-v1');
    /* Singular vs plural copy: assert the plural form fires for 2. */
    expect(screen.getByText(/2 chapters generated with a different engine/i)).toBeTruthy();
  });

  it('banner uses singular copy when only one chapter has drifted', () => {
    const drifted: Chapter = { ...chapter1, audioModelKey: 'coqui-xtts-v2' };
    renderWithChapters([drifted, chapter2], 'kokoro-v1');
    expect(screen.getByText(/1 chapter generated with a different engine/i)).toBeTruthy();
  });

  it('shows a per-engine voice-count caption (not a drift warning) for a mixed-engine chapter', () => {
    /* False-drift fix: a chapter whose voices span engines (narrator on
       Kokoro + dialogue on Qwen) is intentional, not drift. Show the
       breakdown instead of the amber "Generated with X" warning, even when
       its stamped audioModelKey differs from the active engine. */
    const mixed: Chapter = {
      ...chapter1,
      audioModelKey: 'kokoro-v1',
      audioEngines: { kokoro: 1, qwen: 6 },
    };
    renderWithChapters([mixed, chapter2], 'coqui-xtts-v2');
    expect(screen.getByText(/Kokoro \(1\), Qwen \(6\)/)).toBeTruthy();
    expect(screen.queryByText(/Generated with .* · current engine is/i)).toBeNull();
  });

  it('a mixed-engine chapter does not contribute to the top-of-view drift banner', () => {
    const mixed: Chapter = {
      ...chapter1,
      audioModelKey: 'kokoro-v1',
      audioEngines: { kokoro: 1, qwen: 6 },
    };
    renderWithChapters([mixed, chapter2], 'coqui-xtts-v2');
    expect(screen.queryByText(/generated with a different engine/i)).toBeNull();
  });

  it('chapters with no audioModelKey stamp (legacy / never-rendered) do not contribute drift signal', () => {
    /* Unstamped done chapter: silent. The opportunistic backfill runs
       on the server; until it lands we don't nag the user. */
    const unstamped: Chapter = { ...chapter1 /* no audioModelKey */ };
    renderWithChapters([unstamped, chapter2], 'kokoro-v1');
    expect(screen.queryByText(/generated with a different engine/i)).toBeNull();
  });

  it('excluded chapters do not contribute to drift even when their audioModelKey would mismatch', () => {
    /* Edge case: a previously-rendered chapter that the user later
       excluded shouldn't surface drift — the chapter is no longer in
       the active book, so its rendered engine is irrelevant. The
       counter computation filters on activeChapters first. */
    const excludedDrifted: Chapter = {
      ...chapter1,
      audioModelKey: 'coqui-xtts-v2',
      excluded: true,
    };
    renderWithChapters([excludedDrifted, chapter2], 'kokoro-v1');
    expect(screen.queryByText(/generated with a different engine/i)).toBeNull();
  });

  it('does not flag a whole cast pinned to 1.7B as drifted against a stale 0.6B run-default (reported bug)', () => {
    /* Per-character ttsModelKey overrides win over the run-default modelKey
       in synthesis (routeFor) and in the generation header's engineLabel
       (effectiveEngineLabel) — drift detection must agree with both, or a
       cast pinned above the raw default gets falsely flagged as "generated
       with a different engine" / reported as a downgrade to the raw
       default. */
    const pinnedCast: Character[] = characters.map((c) => ({
      ...c,
      ttsModelKey: 'qwen3-tts-1.7b',
    }));
    const rendered17b: Chapter = { ...chapter1, audioModelKey: 'qwen3-tts-1.7b' };
    renderWithChapters([rendered17b, chapter2], 'qwen3-tts-0.6b', pinnedCast);
    expect(screen.queryByText(/generated with a different engine/i)).toBeNull();
    expect(screen.queryByText(/Generated with .* · current engine is/i)).toBeNull();
  });

  it('ignores a stale ttsModelKey on a character since moved off Qwen when resolving the effective tier', () => {
    /* ttsModelKey is "Ignored for non-Qwen characters" (openapi) — a character
       moved to another engine can carry a leftover value from before the
       move. Folding it into the drift comparison anyway would reintroduce a
       false "Mixed" tier and fall back to the raw run-default, exactly the
       bug this fix eliminates. */
    const mixedPinCast: Character[] = [
      { ...characters[0], ttsEngine: 'qwen', ttsModelKey: 'qwen3-tts-1.7b' },
      { ...characters[1], ttsEngine: 'kokoro', ttsModelKey: 'qwen3-tts-0.6b' },
    ];
    const rendered17b: Chapter = { ...chapter1, audioModelKey: 'qwen3-tts-1.7b' };
    renderWithChapters([rendered17b, chapter2], 'qwen3-tts-0.6b', mixedPinCast);
    expect(screen.queryByText(/generated with a different engine/i)).toBeNull();
    expect(screen.queryByText(/Generated with .* · current engine is/i)).toBeNull();
  });
});

describe('GenerationView — reassignment staleness caption (Bug 2)', () => {
  /* A done chapter whose sentence→speaker assignments were changed after it was
     rendered shows an amber "Sentences reassigned · regenerate to refresh"
     caption, derived from the change-log boundary_move time vs audioRenderedAt. */
  function renderWithReassign(chapters: Chapter[], reassignedChapterIds: number[]): void {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters(chapters));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters,
        sentences,
      } as any),
    );
    /* bumpBoundaryMove stamps `at` to "now", which is after the fixed past
       render time below — so these chapters read stale deterministically. */
    for (const id of reassignedChapterIds) {
      store.dispatch(changeLogSlice.actions.bumpBoundaryMove({ chapterId: id, count: 1 }));
    }
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={chapters}
          characters={characters}
          paused
          title="Reassign Fixture"
          bookId="b1"
          modelKey="kokoro-v1"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  const RENDERED_PAST = '2020-01-01T00:00:00Z';
  const doneStampable: Chapter = {
    ...chapter1,
    audioModelKey: 'kokoro-v1',
    audioRenderedAt: RENDERED_PAST,
  };

  it('shows the caption on a done chapter reassigned after it was rendered', () => {
    renderWithReassign([doneStampable, chapter2], [1]);
    expect(screen.getByText(/Sentences reassigned · regenerate to refresh/i)).toBeInTheDocument();
  });

  it('does NOT show the caption when the chapter was never reassigned', () => {
    renderWithReassign([doneStampable, chapter2], []);
    expect(screen.queryByText(/Sentences reassigned/i)).toBeNull();
  });

  it('does NOT show the caption for a queued (un-rendered) chapter even if reassigned', () => {
    /* chapter2 is queued — a reassignment there has nothing rendered to stale. */
    renderWithReassign([doneStampable, chapter2], [2]);
    expect(screen.queryByText(/Sentences reassigned/i)).toBeNull();
  });
});

describe('GenerationView — precise reassignment staleness via render map (#650)', () => {
  /* When the server ships a per-chapter render-time sentence→speaker map, the
     Generate view diffs it against the LIVE manuscript instead of using the
     time-based change-log heuristic — precise (a reassign-then-undo reads
     not-stale) and immediate. Chapter 1's fixture sentences are
     {1:narrator, 2:marlow, 3:marlow}. */
  function renderWithRenderMap(
    renderedSpeakersByChapter: Record<number, Record<number, string>>,
  ): void {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    /* hydrateFromBookState is the only setter for renderedSpeakersByChapter. */
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId: 'b1',
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-a' },
          { id: 2, title: 'Chapter 2', slug: '02-b' },
        ],
        completedSlugs: ['01-a'],
        characters,
        renderedSpeakersByChapter,
      } as any),
    );
    store.dispatch(chaptersSlice.actions.setChapters([chapter1, chapter2]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [chapter1, chapter2],
        sentences,
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[chapter1, chapter2]}
          characters={characters}
          paused
          title="Render Map Fixture"
          bookId="b1"
          modelKey="kokoro-v1"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('shows the caption when the live mapping differs from the render map', () => {
    /* Render had sentence 2 on narrator; the manuscript now has it on marlow. */
    renderWithRenderMap({ 1: { 1: 'narrator', 2: 'narrator', 3: 'marlow' } });
    expect(screen.getByText(/Sentences reassigned · regenerate to refresh/i)).toBeInTheDocument();
  });

  it('does NOT show the caption when the live mapping matches the render map (no false positive)', () => {
    /* Identical to the fixture sentences → not stale, even if the time-based
       heuristic would have flagged it. */
    renderWithRenderMap({ 1: { 1: 'narrator', 2: 'marlow', 3: 'marlow' } });
    expect(screen.queryByText(/Sentences reassigned/i)).toBeNull();
  });

  it('shows the caption when the render map matches but a post-render boundary_move was logged (OR-gate fs-58)', () => {
    /* The precise render-map diff returns false (characterIds unchanged), but a
       boundary_move event was logged after audioRenderedAt — e.g. a strip_tag or
       fix_emotion op that doesn't change which character speaks. The OR-gate
       (Task 3) must catch this and mark the chapter stale. */
    const RENDERED_PAST = '2020-01-01T00:00:00Z';
    const doneWithStamp: Chapter = {
      ...chapter1,
      audioRenderedAt: RENDERED_PAST,
    };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    /* Render map exactly matches current sentences → precise diff returns false. */
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId: 'b1',
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-a' },
          { id: 2, title: 'Chapter 2', slug: '02-b' },
        ],
        completedSlugs: ['01-a'],
        characters,
        renderedSpeakersByChapter: { 1: { 1: 'narrator', 2: 'marlow', 3: 'marlow' } },
      } as any),
    );
    store.dispatch(chaptersSlice.actions.setChapters([doneWithStamp, chapter2]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [doneWithStamp, chapter2],
        sentences,
      } as any),
    );
    /* A post-render boundary_move (e.g. from strip_tag / fix_emotion) that
       doesn't change characterId assignments. */
    store.dispatch(changeLogSlice.actions.bumpBoundaryMove({ chapterId: 1, count: 1 }));
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[doneWithStamp, chapter2]}
          characters={characters}
          paused
          title="OR-gate Fixture"
          bookId="b1"
          modelKey="kokoro-v1"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    expect(screen.getByText(/Sentences reassigned · regenerate to refresh/i)).toBeInTheDocument();
  });
});

describe('GenerationView — precise text-edit staleness via render text map (#1105)', () => {
  /* When the server ships a per-chapter render-time sentence→textHash map, the
     Generate view flags a done chapter whose live sentence TEXT differs from what
     was rendered — even when the speaker assignments are unchanged (the case a
     strip_tag / manual / direct-JSON text edit produces). Chapter 1's fixture
     sentences are id1 'A long room.', id2 'Hello there friend!',
     id3 'How are you today on this fine evening?'. */
  function renderWithTextMap(renderedTextByChapter: Record<number, Record<number, string>>): void {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId: 'b1',
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-a' },
          { id: 2, title: 'Chapter 2', slug: '02-b' },
        ],
        completedSlugs: ['01-a'],
        characters,
        /* Speaker map matches the fixture → the #650 diff returns false, isolating
           the #1105 text diff as the only thing that can flag staleness here. */
        renderedSpeakersByChapter: { 1: { 1: 'narrator', 2: 'marlow', 3: 'marlow' } },
        renderedTextByChapter,
      } as any),
    );
    store.dispatch(chaptersSlice.actions.setChapters([chapter1, chapter2]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [chapter1, chapter2],
        sentences,
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[chapter1, chapter2]}
          characters={characters}
          paused
          title="Text Map Fixture"
          bookId="b1"
          modelKey="kokoro-v1"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('shows the caption when a rendered sentence text was edited (speakers unchanged)', () => {
    /* Render-time text for id2 was the OLD wording; the live fixture now has
       'Hello there friend!'. Hash differs → stale, even though the speaker map
       matches and no boundary_move was logged. */
    renderWithTextMap({
      1: {
        1: textHashForStale('A long room.'),
        2: textHashForStale('Hello there, old friend.'), // edited since render
        3: textHashForStale('How are you today on this fine evening?'),
      },
    });
    expect(screen.getByText(/Sentences reassigned · regenerate to refresh/i)).toBeInTheDocument();
  });

  it('does NOT show the caption when the live text matches the render text map (no false positive)', () => {
    renderWithTextMap({
      1: {
        1: textHashForStale('A long room.'),
        2: textHashForStale('Hello there friend!'),
        3: textHashForStale('How are you today on this fine evening?'),
      },
    });
    expect(screen.queryByText(/Sentences reassigned/i)).toBeNull();
  });
});

describe('GenerationView — precise instruct-edit staleness via render instruct map (fs-58)', () => {
  /* When the server ships a per-chapter render-time sentence→instructHash map (only
     populated on the qwen-1.7b liveInstruct path), the Generate view flags a done
     chapter whose live sentence INSTRUCT differs from what was rendered — even when
     speakers and text are unchanged. Mirrors renderWithTextMap, but feeds
     renderedInstructByChapter and seeds sentence 1 with a live instruct. */
  function renderWithInstructMap(renderedInstructByChapter: Record<number, Record<number, string>>): void {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId: 'b1',
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-a' },
          { id: 2, title: 'Chapter 2', slug: '02-b' },
        ],
        completedSlugs: ['01-a'],
        characters,
        /* Speaker + text maps match the fixture → the #650 and #1105 diffs both
           return false, isolating the fs-58 instruct diff as the only thing that
           can flag staleness here. */
        renderedSpeakersByChapter: { 1: { 1: 'narrator', 2: 'marlow', 3: 'marlow' } },
        renderedTextByChapter: {
          1: {
            1: textHashForStale('A long room.'),
            2: textHashForStale('Hello there friend!'),
            3: textHashForStale('How are you today on this fine evening?'),
          },
        },
        renderedInstructByChapter,
      } as any),
    );
    store.dispatch(chaptersSlice.actions.setChapters([chapter1, chapter2]));
    /* Seed a live instruct on sentence 1 (copy the const array — don't mutate the
       shared fixture). The rendered map below stamps 'old'; the live value is 'new'. */
    const liveSentences = sentences.map((s) =>
      s.id === 1 ? { ...s, instruct: 'new' } : s,
    );
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [chapter1, chapter2],
        sentences: liveSentences,
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[chapter1, chapter2]}
          characters={characters}
          paused
          title="Instruct Map Fixture"
          bookId="b1"
          modelKey="kokoro-v1"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('marks a done chapter stale when its rendered instruct was edited (fs-58)', () => {
    renderWithInstructMap({ 1: { 1: textHashForStale('old') } }); // live instruct is 'new' ≠ 'old'
    expect(screen.getByText(/Sentences reassigned · regenerate to refresh/i)).toBeInTheDocument();
  });
});

describe('GenerationView — bulk Regenerate all drifted (plan 35 follow-up)', () => {
  /* The banner now carries a "Regenerate all" affordance that confirms
     once and dispatches regenerateChapterIds for every drifted chapter
     in one shot. This describe pins the confirm-dialog flow + dispatched
     payload + slice state transitions end-to-end. */

  function makeDriftStore(chapters: Chapter[]) {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters(chapters));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters,
        sentences,
      } as any),
    );
    return store;
  }

  function renderDrift(store: ReturnType<typeof makeDriftStore>, chapters: Chapter[]) {
    return render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={chapters}
          characters={characters}
          paused
          title="Drift Fixture"
          bookId="b1"
          modelKey="kokoro-v1"          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('confirm dialog names the source engine, target engine, and enqueues one queue entry per drifted chapter (plan 102)', async () => {
    const drifted1: Chapter = { ...chapter1, audioModelKey: 'coqui-xtts-v2' };
    const drifted3: Chapter = {
      id: 3,
      title: 'Chapter 3',
      duration: '01:23',
      state: 'done',
      progress: 1,
      characters: { narrator: 'done' },
      audioModelKey: 'coqui-xtts-v2',
    };
    const store = makeDriftStore([drifted1, chapter2, drifted3]);
    renderDrift(store, [drifted1, chapter2, drifted3]);

    /* Plan 102 — drift bulk regen now POSTs /api/queue/enqueue (one
       entry per drifted chapter) instead of dispatching
       regenerateChapterIds. Stub fetch and assert the request body. */
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: () =>
        Promise.resolve({
          entries: [
            {
              id: 'e1',
              bookId: 'b1',
              chapterId: 1,
              scope: 'this',
              status: 'queued',
              order: 0,
              addedAt: '2026-05-23T00:00:00Z',
            },
            {
              id: 'e2',
              bookId: 'b1',
              chapterId: 3,
              scope: 'this',
              status: 'queued',
              order: 1,
              addedAt: '2026-05-23T00:00:00Z',
            },
          ],
          paused: false,
        }),
    } as Response);
    vi.stubGlobal('fetch', fetchMock);

    /* Banner button opens the confirm dialog. */
    const bannerBtn = screen.getByRole('button', { name: /^Regenerate all$/ });
    fireEvent.click(bannerBtn);

    /* Title carries the count + target engine label; body carries the
       source engine label. The dialog also re-uses the "Existing audio
       remains available" copy from the per-chapter modal for continuity. */
    expect(screen.getByText(/Regenerate 2 chapters with Kokoro v1\?/)).toBeInTheDocument();
    expect(screen.getByText(/rendered with/i).textContent).toMatch(/Coqui XTTS v2/);
    expect(screen.getByText(/Existing audio remains available/i)).toBeInTheDocument();

    /* Confirm — the button label includes the count for plural cases. */
    fireEvent.click(screen.getByRole('button', { name: /Regenerate all 2/ }));

    /* The enqueue thunk fires /api/queue/enqueue with the drifted ids
       expanded to one queue entry each. Wait a microtask so the thunk's
       fetch lands before the assertion. */
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/queue/enqueue',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const call = fetchMock.mock.calls.find((c) => c[0] === '/api/queue/enqueue');
    const body = JSON.parse((call?.[1] as { body: string }).body) as {
      entries: { bookId: string; chapterId: number; scope: string }[];
    };
    expect(body.entries.map((e) => e.chapterId)).toEqual([1, 3]);
    expect(body.entries.every((e) => e.scope === 'this' && e.bookId === 'b1')).toBe(true);
    vi.unstubAllGlobals();
  });

  it('singular copy when only one chapter is drifted', () => {
    const drifted: Chapter = { ...chapter1, audioModelKey: 'coqui-xtts-v2' };
    const store = makeDriftStore([drifted, chapter2]);
    renderDrift(store, [drifted, chapter2]);

    fireEvent.click(screen.getByRole('button', { name: /^Regenerate all$/ }));
    /* "1 chapter" not "1 chapters"; confirm button singular too. */
    expect(screen.getByText(/Regenerate 1 chapter with Kokoro v1\?/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Regenerate 1 chapter/ })).toBeInTheDocument();
  });

  it('mid-run banner adds the "interrupt the current run" warning to the confirm body', () => {
    /* When any chapter is in_progress, the bulk-regen would interrupt
       the live SSE. Surface that to the user inside the confirm body
       instead of disabling the button. */
    const drifted: Chapter = { ...chapter1, audioModelKey: 'coqui-xtts-v2' };
    const live: Chapter = { ...chapter2, state: 'in_progress', progress: 0.4 };
    const store = makeDriftStore([drifted, live]);
    renderDrift(store, [drifted, live]);

    fireEvent.click(screen.getByRole('button', { name: /^Regenerate all$/ }));
    expect(screen.getByText(/interrupt the current run/i)).toBeInTheDocument();
  });

  it('Cancel closes the dialog without dispatching anything', () => {
    const drifted: Chapter = { ...chapter1, audioModelKey: 'coqui-xtts-v2' };
    const store = makeDriftStore([drifted, chapter2]);
    renderDrift(store, [drifted, chapter2]);

    fireEvent.click(screen.getByRole('button', { name: /^Regenerate all$/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }));

    /* Dialog gone, no regenerate dispatched — no chapter row flipped to
       in_progress (the regen reducers' observable side-effect; the old
       pendingRegen / regenEpoch fields were removed in plan 102 Should #5). */
    expect(screen.queryByText(/Regenerate 1 chapter with Kokoro v1\?/)).not.toBeInTheDocument();
    expect(store.getState().chapters.chapters.every((c) => c.state !== 'in_progress')).toBe(true);
  });

  it('mixed source engines render side-by-side in the dialog body', () => {
    /* Accumulated drift: one Coqui-rendered + one Gemini-rendered chapter
       both differ from the active Kokoro engine. The body should name
       both source engines rather than awkwardly picking one. */
    const coquiDrift: Chapter = { ...chapter1, audioModelKey: 'coqui-xtts-v2' };
    const geminiDrift: Chapter = {
      id: 3,
      title: 'Chapter 3',
      duration: '01:23',
      state: 'done',
      progress: 1,
      characters: { narrator: 'done' },
      audioModelKey: 'gemini-2.5-flash',
    };
    const store = makeDriftStore([coquiDrift, chapter2, geminiDrift]);
    renderDrift(store, [coquiDrift, chapter2, geminiDrift]);

    fireEvent.click(screen.getByRole('button', { name: /^Regenerate all$/ }));
    const body = screen.getByText(/rendered across/i);
    expect(body.textContent).toMatch(/Coqui XTTS v2/);
    expect(body.textContent).toMatch(/Gemini/);
  });
});

describe('GenerationView — Include in book (subset re-analysis)', () => {
  /* Pre-fix the un-exclude path dispatched ONLY chaptersActions.mergeSubsetAnalysis,
     so the chapter's sentences never reached manuscript.sentences and audio
     generation had nothing to synthesise. The handler now triple-merges
     (cast + chapters + manuscript) on success, runs subset analysis
     unconditionally (no stale-cache heuristic), surfaces inline progress
     with phase + percentage, supports Cancel via AbortController, and
     gates local-analyzer-mid-generation behind the existing
     useLocalAnalyzerGuard modal. */

  const ch3Excluded: Chapter = {
    id: 3,
    title: 'Chapter 3',
    duration: '00:00',
    state: 'queued',
    progress: 0,
    excluded: true,
    characters: {},
  };

  /* Subset-analysis response shaped to mirror the live server payload:
     full re-folded cast + the chapter's freshly-attributed sentences +
     a chapters list reset to queued state. */
  const subsetResponse = {
    bookId: 'b1',
    manuscriptId: 'm1',
    title: 'the Coalfall Commission',
    phaseTimings: [],
    characters: [
      ...characters,
      { id: 'wren', name: 'Wren', role: 'Protagonist', color: 'magenta' as const },
    ],
    chapters: [
      { ...chapter1, characters: {} },
      { ...chapter2, characters: {} },
      { ...ch3Excluded, excluded: undefined, characters: {} },
    ],
    sentences: [
      { id: 50, chapterId: 3, characterId: 'narrator', text: 'Chapter three begins.' },
      { id: 51, chapterId: 3, characterId: 'wren', text: 'I have something to say.' },
    ],
    libraryMatches: [],
  };

  function makeIncludeStore({
    selectedModel,
    activeStream,
    withMiddleware,
    chapters = [chapter1, chapter2, ch3Excluded],
    preloadedState,
  }: {
    selectedModel?: string;
    activeStream?: { bookId: string; modelKey: string };
    withMiddleware?: boolean;
    chapters?: Chapter[];
    /** Take this state as it is: none of the seeding below runs. */
    preloadedState?: object;
  } = {}) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        analysis: analysisSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
      middleware: (g) => (withMiddleware ? g().concat(analysisStreamMiddleware) : g()),
      /* Cast so the option does not take over the store's state type. */
      preloadedState: preloadedState as undefined,
    });
    if (preloadedState) return store;
    store.dispatch(chaptersSlice.actions.setChapters(chapters));
    store.dispatch(chaptersSlice.actions.setCurrentBookId('b1'));
    /* Order matters: hydrateFromAnalysis FIRST while manuscriptId is
       still null so the slice takes the wholesale-replace branch and
       wipes the demo fixture (which seeds 14 chapter-3 sentences and
       would pollute our subset-merge assertions). uploadComplete
       second to set manuscriptId — the un-exclude handler bails out
       early when it's null, so we need a value before the click. */
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        manuscriptId: 'm1',
        title: 'the Coalfall Commission',
        characters,
        chapters,
        sentences,
      } as any),
    );
    store.dispatch(
      manuscriptSlice.actions.uploadComplete({
        manuscriptId: 'm1',
        title: 'the Coalfall Commission',
        format: 'plaintext',
        wordCount: 0,
        byteSize: 0,
        uploadedAt: new Date().toISOString(),
        sourceText: '',
      }),
    );
    store.dispatch(castSlice.actions.setCharacters(characters));
    if (selectedModel) {
      store.dispatch(uiSlice.actions.setSelectedModel(selectedModel));
    }
    if (activeStream) {
      store.dispatch(
        chaptersSlice.actions.setActiveStream({
          bookId: activeStream.bookId,

          modelKey: activeStream.modelKey as any,
          done: 0,
          total: 2,
          inProgress: 1,
          lastTickAt: Date.now(),
        } as any),
      );
    }
    return store;
  }

  function renderInclude(
    store: ReturnType<typeof makeIncludeStore>,
    chapters: Chapter[] = [chapter1, chapter2, ch3Excluded],
  ) {
    return render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={chapters}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('Re-analyse on a done chapter confirms, then calls runAnalysisForChapters([id]) for that chapter only', async () => {
    const store = makeIncludeStore();
    runAnalysisForChaptersSpy.mockReturnValue(new Promise(() => {})); // keep it pending
    renderInclude(store);

    // Chapter 1 is done → its action row carries the Re-analyse button.
    fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
    // Confirm dialog appears; nothing fires until the user confirms.
    expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));

    expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1);
    expect(runAnalysisForChaptersSpy).toHaveBeenCalledWith('m1', [1], expect.anything());
  });

  it('#3400 pass 7 — Include / Exclude / Generate-this-chapter are disabled while the book restructures (they carry a chapter id a restructure renumbers)', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const store = makeIncludeStore();
    renderInclude(store);
    // control: not restructuring → the Include button is enabled
    const include = screen.getByRole('button', { name: /\+ Include in book/i });
    expect(include).toBeEnabled();

    act(() => {
      store.dispatch(uiSlice.actions.setRestructuringBook('b1'));
    });
    expect(include).toBeDisabled();
    expect(include).toHaveAttribute('title', RESTRUCTURING_REASON);
    fireEvent.click(include);

    // Chapter 2 is queued: its expanded panel carries Generate + Exclude.
    fireEvent.click(screen.getByText('Chapter 2'));
    const generate = screen.getByRole('button', { name: /Generate chapter 2/i });
    expect(generate).toBeDisabled();
    expect(generate).toHaveAttribute('title', RESTRUCTURING_REASON);
    fireEvent.click(generate);
    for (const b of screen.getAllByRole('button', { name: /Exclude/i })) {
      expect(b).toBeDisabled();
      fireEvent.click(b);
    }
    await Promise.resolve();

    expect(setChapterExcludedSpy).not.toHaveBeenCalled();
    expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('#3400 pass 7 — Rename is disabled (with the reason) on both row variants while the book restructures', () => {
    const store = makeIncludeStore();
    renderInclude(store);
    // Chapter 1 (done): Rename sits in the action row; chapter 2 (queued): in the expanded panel.
    const doneRename = screen.getByTestId('chapter-row-1-rename');
    expect(doneRename).toBeEnabled();
    fireEvent.click(screen.getByText('Chapter 2'));
    const queuedRename = screen.getByTestId('chapter-row-2-rename');
    expect(queuedRename).toBeEnabled();

    act(() => {
      store.dispatch(uiSlice.actions.setRestructuringBook('b1'));
    });
    for (const b of [doneRename, queuedRename]) {
      expect(b).toBeDisabled();
      expect(b).toHaveAttribute('title', RESTRUCTURING_REASON);
      fireEvent.click(b);
    }
    expect(screen.queryByTestId('edit-chapter-title-input')).toBeNull();
  });

  it('#3084 a non-story overflow warning on the Re-analyse subset call surfaces as a warn toast', async () => {
    const store = makeIncludeStore();
    runAnalysisForChaptersSpy.mockReturnValue(new Promise(() => {}));
    renderInclude(store);
    fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
    fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
    const opts = runAnalysisForChaptersSpy.mock.calls[0][2] as {
      onWarning?: (w: { code: string; message: string }) => void;
    };
    act(() => {
      opts.onWarning?.({ code: 'some-other-warning', message: 'other' });
      opts.onWarning?.({ code: 'analyzer-reasoning-overflow-nonstory', message: 'fell back' });
    });
    const toasts = store.getState().notifications.toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      kind: 'warn',
      dedupeKey: 'analyzer-reasoning-overflow-nonstory',
      message: 'fell back',
    });
  });

  it('#3084 a non-story overflow warning on the Include subset call surfaces as a warn toast', async () => {
    const store = makeIncludeStore();
    runAnalysisForChaptersSpy.mockReturnValue(new Promise(() => {}));
    renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalled());
    const opts = runAnalysisForChaptersSpy.mock.calls[0][2] as {
      onWarning?: (w: { code: string; message: string }) => void;
    };
    act(() => {
      opts.onWarning?.({ code: 'analyzer-reasoning-overflow-nonstory', message: 'fell back' });
    });
    expect(store.getState().notifications.toasts).toHaveLength(1);
  });

  it('#3202 on subset_in_progress (Re-analyse flow), surfaces the server message instead of a generic failure', async () => {
    const store = makeIncludeStore();
    runAnalysisForChaptersSpy.mockRejectedValueOnce(
      new AnalysisError(
        'A different subset re-analysis is already in progress for this manuscript: Chapter 5.',
        'subset_in_progress',
      ),
    );
    renderInclude(store);

    fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
    fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));

    expect(
      await screen.findByText(
        /^A different subset re-analysis is already in progress for this manuscript: Chapter 5\.$/i,
      ),
    ).toBeInTheDocument();
  });

  /* #3215 pass-2 review (C1/B2) regression: a rejected subset_in_progress
     collision must not clobber-and-strand the snapshot of the OTHER,
     genuinely-running subset job. This exercises handleReanalyse (chapter 1
     is a "done" chapter, so its row's action is Re-analyse, not Include) —
     the optimistic setActiveStream it dispatches right before the POST
     overwrote the running job's snapshot pre-fix, and the rejection either
     cleared it outright (the C1 bug) or left the clobbered value
     permanently stuck (the B2 bug this round fixed) — either way the live
     job on chapter 5 became invisible. Revert handleReanalyse's
     priorSnapshot capture/restore in generation.tsx and this test reddens:
     activeStream ends up holding chapter 1's clobbered snapshot instead of
     chapter 5's (verified). */
  it('#3215 C1/B2 — a rejected subset_in_progress collision restores the other, still-running job\'s snapshot instead of stranding it', async () => {
    const store = makeIncludeStore();
    const otherJobSnapshot: AnalysisStreamSnapshot = {
      bookId: 'b1',
      manuscriptId: 'm1',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 40,
      remainingMs: null,
      lastTickAt: Date.now(),
      state: 'running',
      kind: 'subset',
      subsetChapterIds: [5],
    };
    store.dispatch(analysisActions.setActiveStream(otherJobSnapshot));

    runAnalysisForChaptersSpy.mockRejectedValueOnce(
      new AnalysisError(
        'A different subset re-analysis is already in progress for this manuscript: Chapter 5.',
        'subset_in_progress',
      ),
    );
    renderInclude(store);

    fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
    fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));

    await screen.findByText(
      /^A different subset re-analysis is already in progress for this manuscript: Chapter 5\.$/i,
    );

    expect(store.getState().analysis.activeStream).toEqual(otherJobSnapshot);
  });

  /* B4 regression: the Include button (not Re-analyse)'s subset_in_progress path
     must also restore the prior snapshot. This exercizes the include-flow path
     that handleInclude takes (vs. handleReanalyse for Re-analyse) — both paths
     had their priorSnapshot restore added in B2, but only handleReanalyse had a
     test, so the include path could silently regress. */
  it('B4 — Include flow: a rejected subset_in_progress collision restores the other job\'s snapshot', async () => {
    const store = makeIncludeStore();
    const otherJobSnapshot: AnalysisStreamSnapshot = {
      bookId: 'b1',
      manuscriptId: 'm1',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 40,
      remainingMs: null,
      lastTickAt: Date.now(),
      state: 'running',
      kind: 'subset',
      subsetChapterIds: [5],
    };
    store.dispatch(analysisActions.setActiveStream(otherJobSnapshot));

    runAnalysisForChaptersSpy.mockRejectedValueOnce(
      new AnalysisError(
        'A different subset re-analysis is already in progress for this manuscript: Chapter 5.',
        'subset_in_progress',
      ),
    );
    renderInclude(store);

    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));

    await screen.findByText(
      /^A different subset re-analysis is already in progress for this manuscript: Chapter 5\.$/i,
    );

    expect(store.getState().analysis.activeStream).toEqual(otherJobSnapshot);
  });

  /* #3436 — the server refuses an include with 409 `book_busy` while an analysis
     is registered for the book. Nothing was started or flipped, so the row shows
     the server's sentence as a refusal, the prior snapshot is restored, and no
     analysis-gap note is set. */
  it('#3436 — Include flow: a book_busy refusal of the include POST shows on the row and restores the snapshot', async () => {
    const store = makeIncludeStore();
    const otherJobSnapshot: AnalysisStreamSnapshot = {
      bookId: 'b1',
      manuscriptId: 'm1',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 40,
      remainingMs: null,
      lastTickAt: Date.now(),
      state: 'running',
      kind: 'subset',
      subsetChapterIds: [5],
    };
    store.dispatch(analysisActions.setActiveStream(otherJobSnapshot));
    const sentence =
      'This book is busy (analysing). Chapters cannot be added back while it is analysing, so this chapter was not included. Wait for the analysis to finish, then include it.';
    setChapterExcludedSpy.mockRejectedValueOnce(Object.assign(new Error(sentence), { code: 'book_busy' }));
    renderInclude(store);

    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));

    await screen.findByText(sentence);
    expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();
    expect(store.getState().analysis.activeStream).toEqual(otherJobSnapshot);
    expect(store.getState().chapters.analysisGapById?.[3]).toBeUndefined();
    expect(store.getState().chapters.chapters.find((c) => c.id === 3)?.excluded).toBe(true);
  });

  /* #3774 — an include POST that FAILED (a 500 here; the server refuses an
     include with `book_busy` only while an analysis is registered, #3436, the test above) started no job of ours, so the
     snapshot of another chapter's still-running subset job, which this click
     took over, is put back. */
  it('#3774 — Include flow: a failed include POST restores the other job\'s snapshot', async () => {
    const store = makeIncludeStore();
    const otherJobSnapshot: AnalysisStreamSnapshot = {
      bookId: 'b1',
      manuscriptId: 'm1',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 40,
      remainingMs: null,
      lastTickAt: Date.now(),
      state: 'running',
      kind: 'subset',
      subsetChapterIds: [5],
    };
    store.dispatch(analysisActions.setActiveStream(otherJobSnapshot));
    setChapterExcludedSpy.mockRejectedValueOnce(new Error('Server error (500)'));
    renderInclude(store);

    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));

    await screen.findByText(/Server error \(500\)/);
    expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();
    expect(store.getState().analysis.activeStream).toEqual(otherJobSnapshot);
  });

  /* #3774 — pins the `includePosted` guard: once the include POST landed, the
     snapshot is THIS include's own, so a failing subset run clears it rather
     than restoring what was there before. Mutating the guard to always restore
     turns this red. */
  it('#3774 — Include flow: a subset run that fails AFTER the include POST landed clears the snapshot (does not restore the prior one)', async () => {
    const store = makeIncludeStore();
    store.dispatch(
      analysisActions.setActiveStream({
        bookId: 'b1',
        manuscriptId: 'm1',
        phaseId: 0,
        phaseLabel: 'Detecting characters',
        phaseProgress: 40,
        remainingMs: null,
        lastTickAt: Date.now(),
        state: 'running',
        kind: 'subset',
        subsetChapterIds: [5],
      }),
    );
    runAnalysisForChaptersSpy.mockRejectedValueOnce(new Error('analyzer offline'));
    renderInclude(store);

    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));

    await screen.findByText(/Re-analysis failed: analyzer offline/i);
    expect(setChapterExcludedSpy).toHaveBeenCalledWith('b1', 3, false);
    expect(store.getState().analysis.activeStream).toBeNull();
  });

  /* #3774 — Include is disabled while ANY long job holds the book (the server
     refuses the rollback's re-exclude meanwhile, and only the include's own
     subset job is the one Cancel stops). */
  describe('#3774 — Include is disabled while a long job holds the book', () => {
    it.each([
      ['a render', ['render'], 'rendering audio'],
      ['a loudness fix or QA scan', ['audio-fix'], 'fixing audio'],
      ['an export', ['export'], 'exporting'],
      ['another chapter\'s subset analysis', ['analysis'], 'analysing'],
      ['two jobs at once', ['render', 'scoring'], 'rendering audio, scoring'],
    ])('%s disables Include with the reason as visible text; it re-enables when the job ends', async (_label, kinds, phrase) => {
      getBookBusySpy.mockResolvedValue(kinds);
      const store = makeIncludeStore();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        renderInclude(store);
        const include = screen.getByRole('button', { name: /\+ Include in book/i });
        await waitFor(() => expect(include).toBeDisabled(), { timeout: 1000 });
        /* the reason is visible text on the row, not a hover-only title (a
           disabled pointer-events-none button never shows its title; touch has
           no hover) */
        const reason = screen.getByText(new RegExp(`This book is busy \\(${phrase}\\)`));
        expect(reason).toBeVisible();
        expect(include).toHaveAttribute('aria-describedby', reason.id);
        expect(include).not.toHaveAttribute('title');
        fireEvent.click(include);
        expect(setChapterExcludedSpy).not.toHaveBeenCalled();
        /* the job ends: the next refresh re-enables the control */
        getBookBusySpy.mockResolvedValue([]);
        await vi.advanceTimersByTimeAsync(6000);
        await waitFor(() => expect(include).toBeEnabled(), { timeout: 1000 });
        expect(screen.queryByText(/This book is busy/)).toBeNull();
        expect(include).not.toHaveAttribute('aria-describedby');
      } finally {
        vi.useRealTimers();
      }
    });

    it('is enabled when no job holds the book', async () => {
      const store = makeIncludeStore();
      renderInclude(store);
      await waitFor(() => expect(getBookBusySpy).toHaveBeenCalledWith('b1'));
      expect(screen.getByRole('button', { name: /\+ Include in book/i })).toBeEnabled();
    });
  });

  /* #3774 pass 3 (E) — Include, Retry and "Accept smaller cast" all end in
     `handleToggleExcluded(id, false)`; the busy state the buttons read can be up
     to 5 s stale, so the include branch itself re-reads `GET /busy` at click
     time and also refuses while this tab's own subset run is live. */
  describe('#3774 — every route into the include flow is gated at click time', () => {
    const ch4Excluded: Chapter = { ...ch3Excluded, id: 4, title: 'Chapter 4' };
    const includePosts = () => setChapterExcludedSpy.mock.calls.filter((c) => c[2] === false);

    async function renderFailedInclude(err: Error) {
      const store = makeIncludeStore();
      runAnalysisForChaptersSpy.mockRejectedValueOnce(err);
      renderInclude(store);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      await screen.findByRole('button', { name: /Retry/ });
      return store;
    }

    it('Retry on an include-origin error row is refused while the book is busy: no include POST, the reason is toasted, the row is untouched', async () => {
      const store = await renderFailedInclude(new Error('analyzer offline'));
      expect(includePosts()).toHaveLength(1);
      /* a render started after the last read: the button has not caught up */
      getBookBusySpy.mockResolvedValue(['render']);
      const retry = screen.getByRole('button', { name: /Retry/ });
      expect(retry).toBeEnabled();
      fireEvent.click(retry);
      await waitFor(() =>
        expect(store.getState().notifications.toasts).toEqual([
          expect.objectContaining({ kind: 'warn', message: expect.stringContaining('rendering audio') }),
        ]),
      );
      expect(includePosts()).toHaveLength(1);
      expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Re-analysis failed: analyzer offline')).toBeInTheDocument();
      /* the click-time read taught the row: Retry is now disabled */
      await waitFor(() => expect(screen.getByRole('button', { name: /Retry/ })).toBeDisabled());
    });

    it('the busy reason shows as visible text beside a disabled Retry', async () => {
      await renderFailedInclude(new Error('analyzer offline'));
      getBookBusySpy.mockResolvedValue(['render']);
      fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
      const reason = await screen.findByText(/This book is busy \(rendering audio\)/);
      expect(reason).toBeVisible();
      expect(screen.getByRole('button', { name: /Retry/ })).toBeDisabled();
    });

    it('"Accept smaller cast" on an include-origin error row is refused while the book is busy', async () => {
      const store = await renderFailedInclude(new AnalysisError('Cast shrank.', 'stage1_shrink_refused'));
      expect(includePosts()).toHaveLength(1);
      getBookBusySpy.mockResolvedValue(['scoring']);
      const accept = screen.getByRole('button', { name: /Accept smaller cast/ });
      expect(accept).toBeEnabled();
      fireEvent.click(accept);
      await waitFor(() =>
        expect(store.getState().notifications.toasts).toEqual([
          expect.objectContaining({ kind: 'warn', message: expect.stringContaining('scoring') }),
        ]),
      );
      expect(includePosts()).toHaveLength(1);
      expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.getByRole('button', { name: /Accept smaller cast/ })).toBeDisabled());
    });

    it('Include itself is refused at click time when the book went busy since the last read', async () => {
      const store = makeIncludeStore();
      renderInclude(store);
      await waitFor(() => expect(getBookBusySpy).toHaveBeenCalled());
      getBookBusySpy.mockResolvedValue(['render']);
      fireEvent.click(screen.getByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(store.getState().notifications.toasts).toHaveLength(1));
      expect(setChapterExcludedSpy).not.toHaveBeenCalled();
      expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();
      expect(store.getState().chapters.chapters.find((c) => c.id === 3)?.excluded).toBe(true);
    });

    it("a second chapter's Include right after the first one started is refused, whether the first is still being checked or already running", async () => {
      const both = [chapter1, chapter2, ch3Excluded, ch4Excluded];
      const store = makeIncludeStore({ chapters: both });
      renderInclude(store, both);
      await waitFor(() => expect(getBookBusySpy).toHaveBeenCalled());
      const includes = screen.getAllByRole('button', { name: /\+ Include in book/i });
      expect(includes).toHaveLength(2);
      /* (1) chapter 3's click-time read is still in flight */
      let release!: (kinds: string[]) => void;
      getBookBusySpy.mockReturnValueOnce(new Promise<string[]>((r) => (release = r)));
      fireEvent.click(includes[0]);
      fireEvent.click(includes[1]);
      await waitFor(() => expect(store.getState().notifications.toasts).toHaveLength(1));
      expect(setChapterExcludedSpy).not.toHaveBeenCalledWith('b1', 4, false);
      /* chapter 3's own check passes and its run starts */
      await act(async () => {
        release([]);
      });
      await waitFor(() => expect(setChapterExcludedSpy).toHaveBeenCalledWith('b1', 3, false));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      /* (2) chapter 3's run is live: chapter 4's Include is unavailable at once,
         not only after the next 5 s poll */
      expect(screen.getByRole('button', { name: /\+ Include in book/i })).toBeDisabled();
      expect(setChapterExcludedSpy).not.toHaveBeenCalledWith('b1', 4, false);
    });

    it('fails closed: when the busy read errors at click time nothing is included and the user is told', async () => {
      getBookBusySpy.mockRejectedValue(new Error('network down'));
      const store = makeIncludeStore();
      renderInclude(store);
      await waitFor(() => expect(getBookBusySpy).toHaveBeenCalled());
      fireEvent.click(screen.getByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() =>
        expect(store.getState().notifications.toasts).toEqual([
          expect.objectContaining({ kind: 'warn', message: expect.stringMatching(/could not check/i) }),
        ]),
      );
      expect(setChapterExcludedSpy).not.toHaveBeenCalled();
      expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();
    });

    it("the busy read is repeated when this view's own subset run starts and when it ends, not only every 5 s", async () => {
      const store = makeIncludeStore();
      let failRun!: (e: Error) => void;
      runAnalysisForChaptersSpy.mockReturnValue(new Promise((_, rej) => (failRun = rej)));
      renderInclude(store);
      await waitFor(() => expect(getBookBusySpy).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      /* start: the click-time gate read (+1) AND the effect's re-read (+1) */
      await waitFor(() => expect(getBookBusySpy.mock.calls.length).toBeGreaterThanOrEqual(3));
      await new Promise((r) => setTimeout(r, 50));
      const afterStart = getBookBusySpy.mock.calls.length;
      await act(async () => {
        failRun(new Error('analyzer offline'));
      });
      await screen.findByRole('button', { name: /Retry/ });
      /* end: one more read, long before the 5 s tick */
      await waitFor(() => expect(getBookBusySpy.mock.calls.length).toBeGreaterThan(afterStart));
    });
  });

  /* #3774 pass 3 (F) — a job started while an include's subset run is live would
     hold the book, so the include's Cancel rollback (re-exclude) is refused for
     up to 20 s and the chapter ends included with no analysis. The Generate view
     disables every control that starts a job until the include run ends. */
  describe('#3774 — job-start controls are disabled while an include run is live', () => {
    const drifted: Chapter = { ...chapter1, audioModelKey: 'kokoro-v1' };
    const failed: Chapter = {
      id: 5,
      title: 'Chapter 5',
      duration: '00:00',
      state: 'failed',
      progress: 0,
      errorReason: 'The voice engine crashed.',
      characters: { narrator: 'failed' },
    };
    const allDone: Chapter = { ...chapter2, state: 'done', progress: 1, characters: { narrator: 'done' } };
    const mixed = [drifted, chapter2, failed, ch3Excluded];
    const complete = [chapter1, allDone, ch3Excluded];

    const cases: [string, Chapter[], string | null, () => HTMLElement][] = [
      ['Resume generation', mixed, null, () => screen.getByTestId('generation-view-resume')],
      ['Regenerate all (drifted chapters)', mixed, null, () => screen.getByRole('button', { name: /Regenerate all/ })],
      ['the book-level Regenerate', complete, null, () => screen.getByRole('button', { name: /^Regenerate$/ })],
      ['a done row\'s Regenerate', mixed, null, () => screen.getByRole('button', { name: 'Regenerate this chapter' })],
      ['a failed row\'s Retry', mixed, null, () => screen.getByRole('button', { name: /^Retry$/ })],
      ['Generate this chapter', mixed, 'Chapter 2', () => screen.getByTestId('chapter-row-2-generate')],
      ['a per-character Regenerate', mixed, 'Chapter 1', () => screen.getByRole('button', { name: 'Regenerate Narrator in this chapter' })],
    ];

    async function startRun(chapters: Chapter[], expand: string | null) {
      /* a run that ends (rejecting AbortError) when its Cancel aborts the signal */
      runAnalysisForChaptersSpy.mockImplementation(
        (_m: string, _c: number[], opts: { signal: AbortSignal }) =>
          new Promise((_, reject) =>
            opts.signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            ),
          ),
      );
      const store = makeIncludeStore({ chapters });
      renderInclude(store, chapters);
      if (expand) fireEvent.click(screen.getByText(expand));
      return store;
    }
    async function clickInclude() {
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
    }

    it.each(cases)('%s is disabled with a visible reason while a chapter is being included, and enabled again after Cancel', async (_label, chapters, expand, find) => {
      await startRun(chapters, expand);
      expect(find()).toBeEnabled();
      expect(screen.queryByTestId('generation-job-start-blocked')).toBeNull();
      await clickInclude();
      expect(find()).toBeDisabled();
      expect(screen.getByTestId('generation-job-start-blocked')).toHaveTextContent(
        /being included.*before starting generation/i,
      );
      /* Cancel ends the run: the controls come back */
      fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }));
      await waitFor(() => expect(find()).toBeEnabled());
      expect(screen.queryByTestId('generation-job-start-blocked')).toBeNull();
    });

    /* #3436 (owner decision 2026-11-21) -- the server refuses a render while the book is
       analysing, so ANY analysis run of the book (a Re-analyse, not just an include) disables the
       same controls, with its own reason. Seeded as the run's store snapshot, which is what
       outlives the view. */
    const reanalyseSnapshot: AnalysisStreamSnapshot = {
      bookId: 'b1',
      manuscriptId: 'm1',
      phaseId: 1,
      phaseLabel: 'Attributing',
      phaseProgress: 10,
      remainingMs: null,
      lastTickAt: Date.now(),
      state: 'running',
      kind: 'subset',
      subsetChapterIds: [1],
      subsetOrigin: 'reanalyse',
    };
    it.each(cases)('%s is disabled with the analysing reason while the book is being analysed, and enabled again when it ends', async (_label, chapters, expand, find) => {
      const store = makeIncludeStore({ chapters });
      renderInclude(store, chapters);
      if (expand) fireEvent.click(screen.getByText(expand));
      expect(find()).toBeEnabled();
      act(() => {
        store.dispatch(analysisActions.setActiveStream(reanalyseSnapshot));
      });
      expect(find()).toBeDisabled();
      expect(screen.getByTestId('generation-job-start-blocked')).toHaveTextContent(
        /Analysing.*available when it finishes/i,
      );
      expect(find()).toHaveAttribute('title', expect.stringMatching(/available when it finishes/i));
      act(() => {
        store.dispatch(analysisActions.clearActiveStream());
      });
      expect(find()).toBeEnabled();
      expect(screen.queryByTestId('generation-job-start-blocked')).toBeNull();
    });

    it('a Re-analyse started from the view disables Resume until it ends', async () => {
      let failRun!: (e: Error) => void;
      runAnalysisForChaptersSpy.mockImplementation(
        () =>
          new Promise((_, reject) => {
            failRun = reject;
          }),
      );
      const store = makeIncludeStore({ chapters: mixed });
      renderInclude(store, mixed);
      expect(screen.getByTestId('generation-view-resume')).toBeEnabled();
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('generation-view-resume')).toBeDisabled();
      failRun(new Error('boom'));
      await waitFor(() => expect(screen.getByTestId('generation-view-resume')).toBeEnabled());
    });
  });

  /* #3774 pass 4 — the job-start block is tied to the RUN (the store's analysis
     snapshot), not to the view instance: the include outlives the view, which
     remounts on every navigation. */
  describe('#3774 pass 4 — the include block outlives the view; the gate is bounded and pinned', () => {
    const ch4Excluded: Chapter = { ...ch3Excluded, id: 4, title: 'Chapter 4' };
    const rows = [chapter1, chapter2, ch3Excluded];
    const includePosts = () => setChapterExcludedSpy.mock.calls.filter((c) => c[2] === false);
    const resume = () => screen.getByTestId('generation-view-resume');

    it('H: a remount while the include run is live keeps Resume disabled with the banner', async () => {
      const store = makeIncludeStore({ chapters: rows });
      const first = renderInclude(store, rows);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      expect(resume()).toBeDisabled();
      first.unmount();
      /* the run is still live in the store; a fresh instance has no local state */
      expect(store.getState().analysis.activeStream).toMatchObject({ kind: 'subset', state: 'running' });
      renderInclude(store, rows);
      expect(resume()).toBeDisabled();
      expect(screen.getByTestId('generation-job-start-blocked')).toBeInTheDocument();
    });

    it('H: a remount while a RE-ANALYSE run is live still blocks Resume (the server refuses a render while analysing, #3436)', async () => {
      const store = makeIncludeStore({ chapters: rows });
      const first = renderInclude(store, rows);
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      first.unmount();
      expect(store.getState().analysis.activeStream).toMatchObject({ kind: 'subset', state: 'running' });
      renderInclude(store, rows);
      expect(resume()).toBeDisabled();
      expect(screen.getByTestId('generation-job-start-blocked')).toBeInTheDocument();
    });

    it('H: leaving the view during the click-time busy read starts nothing', async () => {
      const store = makeIncludeStore({ chapters: rows });
      const view = renderInclude(store, rows);
      await waitFor(() => expect(getBookBusySpy).toHaveBeenCalled());
      let release!: (kinds: string[]) => void;
      getBookBusySpy.mockReturnValueOnce(new Promise<string[]>((r) => (release = r)));
      fireEvent.click(screen.getByRole('button', { name: /\+ Include in book/i }));
      view.unmount();
      await act(async () => {
        release([]);
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(includePosts()).toHaveLength(0);
      expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();
    });

    it('H\': the include start POST carries origin include, a re-analyse start carries reanalyse', async () => {
      const store = makeIncludeStore({ chapters: rows });
      renderInclude(store, rows);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      expect(runAnalysisForChaptersSpy.mock.calls[0][2]).toMatchObject({ origin: 'include' });
      fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }));
      runAnalysisForChaptersSpy.mockClear();
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      expect(runAnalysisForChaptersSpy.mock.calls[0][2]).toMatchObject({ origin: 'reanalyse' });
    });

    it('H\': a remount after Cancel, while the rollback still waits for the lease, keeps the block until the rollback ends', async () => {
      const store = makeIncludeStore({ chapters: rows });
      let finishRollback!: () => void;
      setChapterExcludedSpy.mockImplementation((_b: string, id: number, excluded: boolean) =>
        excluded
          ? new Promise((r) => (finishRollback = () => r({ id, title: '', slug: '', excluded: true })))
          : Promise.resolve({ id, title: '', slug: '', excluded: false }),
      );
      runAnalysisForChaptersSpy.mockImplementation(
        (_m: string, _c: number[], opts: { signal: AbortSignal }) =>
          new Promise((_, reject) =>
            opts.signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            ),
          ),
      );
      const first = renderInclude(store, rows);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }));
      await waitFor(() => expect(setChapterExcludedSpy).toHaveBeenCalledWith('b1', 3, true)); // the rollback is waiting
      /* what the stream middleware does when the server's stop lands: the snapshot is no longer 'running' */
      act(() => {
        store.dispatch(analysisActions.setPaused({ manuscriptId: 'm1' }));
      });
      first.unmount();
      renderInclude(store, rows);
      expect(resume()).toBeDisabled();
      expect(screen.getByTestId('generation-job-start-blocked')).toBeInTheDocument();
      await act(async () => finishRollback());
      await waitFor(() => expect(resume()).toBeEnabled());
      expect(screen.queryByTestId('generation-job-start-blocked')).toBeNull();
    });

    it('H\': a FAILED include run (not a Cancel) also holds the block until its rollback ends', async () => {
      const store = makeIncludeStore({ chapters: rows });
      let finishRollback!: () => void;
      setChapterExcludedSpy.mockImplementation((_b: string, id: number, excluded: boolean) =>
        excluded
          ? new Promise((r) => (finishRollback = () => r({ id, title: '', slug: '', excluded: true })))
          : Promise.resolve({ id, title: '', slug: '', excluded: false }),
      );
      runAnalysisForChaptersSpy.mockRejectedValue(new Error('analyzer exploded'));
      const first = renderInclude(store, rows);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(setChapterExcludedSpy).toHaveBeenCalledWith('b1', 3, true)); // the rollback is waiting
      act(() => {
        store.dispatch(analysisActions.clearActiveStream());
      });
      first.unmount();
      renderInclude(store, rows);
      expect(resume()).toBeDisabled();
      expect(screen.getByTestId('generation-job-start-blocked')).toBeInTheDocument();
      await act(async () => finishRollback());
      await waitFor(() => expect(resume()).toBeEnabled());
    });

    it('the busy poll keeps running while a started include has no excluded chapter left (the subset row alone is the include surface)', async () => {
      const oneExcluded = [chapter1, chapter2, ch3Excluded];
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const store = makeIncludeStore({ chapters: oneExcluded });
        const view = renderInclude(store, oneExcluded);
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
        await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
        /* the include landed: no chapter is excluded any more, only the subset row remains */
        const included = [chapter1, chapter2, { ...ch3Excluded, excluded: false }];
        expect(store.getState().chapters.chapters.some((c) => c.excluded)).toBe(false);
        view.rerender(
          <Provider store={store}>
            <HostedGenerationView
              chapters={included}
              characters={characters}
              paused
              title="the Coalfall Commission"
              bookId="b1"
              modelKey="coqui-xtts-v2"
              onRegenerate={() => {}}
              onRegenerateBook={() => {}}
              onRegenerateCharacterInChapter={() => {}}
              onPreview={() => {}}
            />
          </Provider>,
        );
        await vi.advanceTimersByTimeAsync(100);
        const settled = getBookBusySpy.mock.calls.length;
        await vi.advanceTimersByTimeAsync(11_000);
        expect(getBookBusySpy.mock.calls.length).toBeGreaterThanOrEqual(settled + 2);
      } finally {
        vi.useRealTimers();
      }
    });

    /* #3774 pass 6 (J) — after a reload (or a tab opened mid-run) the layout's
       hydrate rebuilds an include-origin snapshot but the stream that would end
       it died with the old page. The Generate view's busy poll ends it: no
       `analysis` job on `/busy` AND the snapshot quiet > STALL_THRESHOLD_MS. */
    describe('J: a store-only include block ends with the run', () => {
      const included = [chapter1, chapter2, { ...ch3Excluded, excluded: false }];
      const hydrated = (lastTickAt: number) =>
        analysisActions.setActiveStream({
          bookId: 'b1',
          manuscriptId: 'm1',
          bookTitle: 'the Coalfall Commission',
          engine: 'local',
          phaseId: 'attribution',
          phaseLabel: 'Attribution',
          phaseProgress: 0.5,
          remainingMs: null,
          lastTickAt,
          state: 'running',
          kind: 'subset',
          subsetChapterIds: [3],
          subsetOrigin: 'include',
          serverConfirmed: true,
        } as any);

      it('a hydrate-shaped include snapshot is cleared once /busy has no analysis job and it has been quiet > 30 s', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const store = makeIncludeStore({ chapters: included, withMiddleware: true });
          act(() => {
            store.dispatch(hydrated(Date.now()));
          });
          renderInclude(store, included);
          expect(resume()).toBeDisabled();
          expect(screen.getByTestId('generation-job-start-blocked')).toBeInTheDocument();
          await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS + 6_000);
          expect(store.getState().analysis.activeStream).toBeNull();
          expect(resume()).toBeEnabled();
          expect(screen.queryByTestId('generation-job-start-blocked')).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      });

      it('a live run (/busy reports analysis) is never cleared, however quiet its snapshot', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          getBookBusySpy.mockResolvedValue(['analysis']);
          const store = makeIncludeStore({ chapters: included, withMiddleware: true });
          act(() => {
            store.dispatch(hydrated(Date.now()));
          });
          renderInclude(store, included);
          await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS * 3);
          expect(store.getState().analysis.activeStream).toMatchObject({ state: 'running' });
          expect(resume()).toBeDisabled();
        } finally {
          vi.useRealTimers();
        }
      });

      it('a fresh snapshot (< 30 s quiet) is not cleared even when /busy has no analysis job yet', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const store = makeIncludeStore({ chapters: included, withMiddleware: true });
          act(() => {
            store.dispatch(hydrated(Date.now()));
          });
          renderInclude(store, included);
          await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS - 10_000);
          expect(getBookBusySpy).toHaveBeenCalled();
          expect(store.getState().analysis.activeStream).toMatchObject({ state: 'running' });
          expect(resume()).toBeDisabled();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    /* #3774 pass 7 (J') — the include snapshot is created at click time, before the job
       registers its lease, so `/busy` truthfully reports no `analysis` for a LIVE include
       until then. Quiet time only counts once the snapshot has server evidence. */
    describe("J': a live include is never cleared before its job has registered", () => {
      const included = [chapter1, chapter2, { ...ch3Excluded, excluded: false }];
      const withFakeTimers = async (body: () => Promise<void>) => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          await body();
        } finally {
          vi.useRealTimers();
        }
      };

      it('P1: no registration for 36 s keeps the snapshot (also across a remount); registration + a tick then runs normally', async () => {
        await withFakeTimers(async () => {
          const store = makeIncludeStore({ chapters: rows });
          const first = renderInclude(store, rows);
          fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
          await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
          await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS + 6_000);
          expect(store.getState().analysis.activeStream).toMatchObject({ state: 'running', subsetOrigin: 'include' });
          first.unmount();
          renderInclude(store, rows);
          expect(resume()).toBeDisabled();
          expect(screen.getByTestId('generation-job-start-blocked')).toBeInTheDocument();
          await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS + 6_000);
          expect(store.getState().analysis.activeStream).toMatchObject({ state: 'running' });
          /* the job registers: /busy reports it, and a phase tick lands */
          getBookBusySpy.mockResolvedValue(['analysis']);
          await vi.advanceTimersByTimeAsync(6_000);
          expect(store.getState().analysis.activeStream).toMatchObject({ serverConfirmed: true });
          act(() => {
            store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 1, lastTickAt: Date.now() }));
          });
          await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS * 2);
          expect(store.getState().analysis.activeStream).toMatchObject({ state: 'running' });
          expect(resume()).toBeDisabled();
        });
      });

      it('freeze: the clock jumping 60 s during the include POST does not clear the snapshot', async () => {
        await withFakeTimers(async () => {
          const store = makeIncludeStore({ chapters: rows });
          let landInclude!: () => void;
          setChapterExcludedSpy.mockImplementation((_b: string, id: number, excluded: boolean) =>
            excluded
              ? Promise.resolve({ id, title: '', slug: '', excluded })
              : new Promise((r) => (landInclude = () => r({ id, title: '', slug: '', excluded }))),
          );
          renderInclude(store, rows);
          fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
          await waitFor(() => expect(includePosts()).toHaveLength(1));
          vi.setSystemTime(Date.now() + 60_000);
          await vi.advanceTimersByTimeAsync(6_000);
          expect(store.getState().analysis.activeStream).toMatchObject({ state: 'running', subsetOrigin: 'include' });
          expect(resume()).toBeDisabled();
          await act(async () => landInclude());
        });
      });

      it('the starting view never clears while its own include request is pending, even after /busy once reported analysis', async () => {
        await withFakeTimers(async () => {
          const store = makeIncludeStore({ chapters: rows });
          getBookBusySpy.mockResolvedValue([]);
          renderInclude(store, rows);
          fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
          await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
          /* another job's lease makes /busy report analysis for a moment, then it ends */
          getBookBusySpy.mockResolvedValue(['analysis']);
          await vi.advanceTimersByTimeAsync(6_000);
          expect(store.getState().analysis.activeStream).toMatchObject({ serverConfirmed: true });
          getBookBusySpy.mockResolvedValue([]);
          await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS + 6_000);
          expect(store.getState().analysis.activeStream).toMatchObject({ state: 'running' });
        });
      });

      /* the clicking tab closed before the job registered: this tab holds only the broadcast
         copy, which no stream will ever confirm or end — the 2-minute rule clears it */
      it('an unconfirmed include snapshot with no analysis job on /busy is kept at 119 s and cleared past 120 s', async () => {
        await withFakeTimers(async () => {
          const store = makeIncludeStore({ chapters: included, withMiddleware: true });
          act(() => {
            store.dispatch(
              analysisActions.setActiveStream({
                bookId: 'b1',
                manuscriptId: 'm1',
                bookTitle: 'the Coalfall Commission',
                engine: 'local',
                phaseId: 1,
                phaseLabel: 'Attribution',
                phaseProgress: 0,
                remainingMs: null,
                lastTickAt: Date.now(),
                state: 'running',
                kind: 'subset',
                subsetChapterIds: [3],
                subsetOrigin: 'include',
              } as any),
            );
          });
          renderInclude(store, included);
          expect(resume()).toBeDisabled();
          await vi.advanceTimersByTimeAsync(119_000);
          expect(store.getState().analysis.activeStream).toMatchObject({ state: 'running' });
          expect(resume()).toBeDisabled();
          await vi.advanceTimersByTimeAsync(7_000);
          expect(store.getState().analysis.activeStream).toBeNull();
          expect(resume()).toBeEnabled();
        });
      });

      it('the starting view never clears its unconfirmed snapshot while its own include request is pending, even past 120 s', async () => {
        await withFakeTimers(async () => {
          const store = makeIncludeStore({ chapters: rows });
          let landInclude!: () => void;
          setChapterExcludedSpy.mockImplementation((_b: string, id: number, excluded: boolean) =>
            excluded
              ? Promise.resolve({ id, title: '', slug: '', excluded })
              : new Promise((r) => (landInclude = () => r({ id, title: '', slug: '', excluded }))),
          );
          renderInclude(store, rows);
          fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
          await waitFor(() => expect(includePosts()).toHaveLength(1));
          await vi.advanceTimersByTimeAsync(121_000);
          expect(store.getState().analysis.activeStream).toMatchObject({ state: 'running', subsetOrigin: 'include' });
          expect(resume()).toBeDisabled();
          await act(async () => landInclude());
        });
      });

      it('real reload order: the view mounts first, then the hydrate-shaped server snapshot lands; the poll then ends it', async () => {
        await withFakeTimers(async () => {
          const store = makeIncludeStore({ chapters: included, withMiddleware: true });
          renderInclude(store, included);
          expect(resume()).toBeEnabled();
          act(() => {
            store.dispatch(
              analysisActions.setActiveStream({
                bookId: 'b1',
                manuscriptId: 'm1',
                bookTitle: 'the Coalfall Commission',
                engine: 'local',
                phaseId: 1,
                phaseLabel: 'Attribution',
                phaseProgress: 0.5,
                remainingMs: null,
                lastTickAt: Date.now(),
                state: 'running',
                kind: 'subset',
                subsetChapterIds: [3],
                subsetOrigin: 'include',
                serverConfirmed: true,
              } as any),
            );
          });
          expect(resume()).toBeDisabled();
          await vi.advanceTimersByTimeAsync(STALL_THRESHOLD_MS + 6_000);
          expect(store.getState().analysis.activeStream).toBeNull();
          expect(resume()).toBeEnabled();
        });
      });
    });

    it('I: Resume scoring on the QA card is disabled with the reason while an include run is live', async () => {
      getQaReportSpy.mockResolvedValue({
        ...MOCK_QA_REPORT,
        voiceDrift: { ...MOCK_QA_REPORT.voiceDrift, chaptersEligible: 12, chaptersScored: 6, charactersPending: ['narrator'] },
      });
      const store = makeIncludeStore({ chapters: rows });
      renderInclude(store, rows);
      expect(await screen.findByRole('button', { name: /resume scoring/i })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      const btn = screen.getByRole('button', { name: /resume scoring/i });
      expect(btn).toBeDisabled();
      expect(btn).toHaveAccessibleDescription(/being included and analysed/i);
    });

    it('a double click on one chapter does nothing the second time (no wrong-reason toast, one include)', async () => {
      const store = makeIncludeStore({ chapters: rows });
      renderInclude(store, rows);
      await waitFor(() => expect(getBookBusySpy).toHaveBeenCalled());
      let release!: (kinds: string[]) => void;
      getBookBusySpy.mockReturnValueOnce(new Promise<string[]>((r) => (release = r)));
      const include = screen.getByRole('button', { name: /\+ Include in book/i });
      fireEvent.click(include);
      fireEvent.click(include);
      expect(store.getState().notifications.toasts).toHaveLength(0);
      await act(async () => {
        release([]);
      });
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      expect(includePosts()).toHaveLength(1);
      expect(store.getState().notifications.toasts).toHaveLength(0);
    });

    it('another chapter Include while a read is in flight says so (not "being analysed")', async () => {
      const both = [chapter1, chapter2, ch3Excluded, ch4Excluded];
      const store = makeIncludeStore({ chapters: both });
      renderInclude(store, both);
      await waitFor(() => expect(getBookBusySpy).toHaveBeenCalled());
      getBookBusySpy.mockReturnValueOnce(new Promise<string[]>(() => {}));
      const includes = screen.getAllByRole('button', { name: /\+ Include in book/i });
      fireEvent.click(includes[0]);
      fireEvent.click(includes[1]);
      await waitFor(() => expect(store.getState().notifications.toasts).toHaveLength(1));
      const msg = store.getState().notifications.toasts[0].message;
      expect(msg).toMatch(/still being checked/i);
      expect(msg).not.toMatch(/being analysed/i);
    });

    it('the click-time gate refuses when a run started elsewhere while the analyzer-guard modal was open', async () => {
      const store = makeIncludeStore({
        chapters: rows,
        selectedModel: 'qwen3.5:4b',
        activeStream: { bookId: 'other-book', modelKey: 'coqui-xtts-v2' },
      });
      renderInclude(store, rows);
      await waitFor(() => expect(getBookBusySpy).toHaveBeenCalled());
      fireEvent.click(screen.getByRole('button', { name: /\+ Include in book/i }));
      await screen.findByText(/Pause audio generation to analyse\?/i);
      /* while it is open, a re-analyse of chapter 1 starts */
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: /Pause and analyse/i }));
      await waitFor(() =>
        expect(store.getState().notifications.toasts).toEqual([
          expect.objectContaining({ message: expect.stringMatching(/being analysed/i) }),
        ]),
      );
      expect(includePosts()).toHaveLength(0);
      expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1);
    });

    it('a hung click-time busy read fails closed after a bounded wait and does not wedge the next click', async () => {
      const store = makeIncludeStore({ chapters: rows });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        renderInclude(store, rows);
        await waitFor(() => expect(getBookBusySpy).toHaveBeenCalled());
        getBookBusySpy.mockReturnValueOnce(new Promise<string[]>(() => {}));
        fireEvent.click(screen.getByRole('button', { name: /\+ Include in book/i }));
        expect(store.getState().notifications.toasts).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(9000);
        await waitFor(() =>
          expect(store.getState().notifications.toasts).toEqual([
            expect.objectContaining({ message: expect.stringMatching(/could not check/i) }),
          ]),
        );
        expect(includePosts()).toHaveLength(0);
        /* the gate is free again: the next click goes through */
        fireEvent.click(screen.getByRole('button', { name: /\+ Include in book/i }));
        await waitFor(() => expect(includePosts()).toHaveLength(1));
      } finally {
        vi.useRealTimers();
      }
    });

    it('the busy poll runs only when some row can show an include-flow button', async () => {
      const noExcluded = [chapter1, chapter2];
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const { unmount } = renderInclude(makeIncludeStore({ chapters: noExcluded }), noExcluded);
        await vi.advanceTimersByTimeAsync(11_000);
        expect(getBookBusySpy).not.toHaveBeenCalled();
        unmount();
        renderInclude(makeIncludeStore({ chapters: rows }), rows);
        await vi.advanceTimersByTimeAsync(6_000);
        expect(getBookBusySpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /* #3435 decision A — the server refuses a subset run while a main analysis
     run is live for the book, so the controls that start one are disabled
     until it is paused. */
  it('Re-analyse and Include are disabled with "Pause the analysis first" while main is live', async () => {
    const store = makeIncludeStore();
    const mainRunning: AnalysisStreamSnapshot = {
      bookId: 'b1',
      manuscriptId: 'm1',
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.3,
      remainingMs: null,
      lastTickAt: Date.now(),
      state: 'running',
      kind: 'main',
    };
    store.dispatch(analysisActions.setActiveStream(mainRunning));
    renderInclude(store);
    expect(screen.getByTestId('chapter-row-1-reanalyse')).toBeDisabled();
    expect(screen.getByRole('button', { name: /\+ Include in book/i })).toBeDisabled();
    expect(screen.getAllByText('Pause the analysis first').length).toBeGreaterThan(0);
    /* Paused → enabled again. */
    act(() => {
      store.dispatch(analysisActions.setPaused({ manuscriptId: 'm1' }));
    });
    expect(screen.getByTestId('chapter-row-1-reanalyse')).not.toBeDisabled();
    expect(screen.getByRole('button', { name: /\+ Include in book/i })).not.toBeDisabled();
    expect(screen.queryByText('Pause the analysis first')).not.toBeInTheDocument();
  });

  it.each([
    ['main_analysis_running', 'The analysis on this book is still stopping. Try again in a moment.'],
    ['chapters_restructuring', 'The chapters of this book are being changed. Try again in a moment.'],
    ['book_busy', 'This book is busy (rendering audio). Analysis is refused while it is rendering audio, so it was not started. Wait for the render to finish, then try again.'],
    /* #5145 - the same 409-before-any-job refusals; they were missing from the view's lists, so the
       clicked row read them as a failed re-analysis (a false gap, struck through, a Retry that repeats it). */
    ['hints_out_of_sync', "This book's chapter list is out of date with its manuscript. Re-parse it from the book's menu in the Library to fix this."],
    ['design_in_progress', 'A "Design full cast" run is in progress for this book. Wait for it to finish (or cancel it) before re-analysing.'],
    ['chapter_analysis_mismatch', 'The saved analysis of chapter 2 ("Chapter 2") does not match its text. Re-analyse that chapter from the Generate screen to rebuild it.'],
  ])('a 409 %s on Include rolls the include back and shows the message on the row as a neutral notice; on Re-analyse shows it on the row', async (code, message) => {
    /* The paused main run is still stopping (the server's draining 409): the
       refusal restores the prior snapshot, as subset_in_progress does, rather
       than clearing it. */
    const pausedMain: AnalysisStreamSnapshot = {
      bookId: 'b1',
      manuscriptId: 'm1',
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.3,
      remainingMs: null,
      lastTickAt: Date.now(),
      state: 'paused',
      kind: 'main',
    };
    /* Include. */
    const store = makeIncludeStore();
    store.dispatch(analysisActions.setActiveStream(pausedMain));
    runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError(message, code));
    const { unmount } = renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, true);
    expect(store.getState().analysis.activeStream).toEqual(pausedMain);
    expect(screen.queryByText(/Re-analysis failed/)).not.toBeInTheDocument();
    expect(store.getState().chapters.analysisGapById?.[3]).toBeUndefined();
    unmount();
    /* Re-analyse. */
    const store2 = makeIncludeStore();
    store2.dispatch(analysisActions.setActiveStream(pausedMain));
    runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError(message, code));
    renderInclude(store2);
    fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
    fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(store2.getState().analysis.activeStream).toEqual(pausedMain);
    /* A refusal wrote nothing: not a failed re-analysis, and no gap on the row. */
    expect(screen.queryByText(/Re-analysis failed/)).not.toBeInTheDocument();
    expect(store2.getState().chapters.analysisGapById?.[1]).toBeUndefined();
  });

  /* #5145 - the Include flow's refusal also names the chapter to re-analyse: it gets the gap note
     (and a Re-analyse), and the include is rolled back. */
  it('a chapter_analysis_mismatch refusal of an Include puts the gap note on the named chapter', async () => {
    const sentence =
      'The saved analysis of chapter 2 ("Chapter 2") does not match its text. Re-analyse that chapter from the Generate screen to rebuild it.';
    const store = makeIncludeStore();
    runAnalysisForChaptersSpy.mockRejectedValueOnce(
      Object.assign(new AnalysisError(sentence, 'chapter_analysis_mismatch'), { chapterId: 2 }),
    );
    renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    await waitFor(() => expect(store.getState().chapters.analysisGapById?.[2]).toEqual({ message: sentence }));
    expect(store.getState().chapters.analysisGapById?.[3]).toBeUndefined();
    expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, true);
  });

  /* #3435 - `cast_incomplete` is a soft stop (a chapter outside this batch, or
     the target's own cast, still has no cast): the row shows the server's
     message, an Include is rolled back as for any failed include, and no
     needs-action snapshot is left behind for a surface that has no way to act
     on it. */
  it('cast_incomplete on Include shows the server message on the row, rolls the include back and leaves no snapshot', async () => {
    const message = 'Phase 0 paused — 1 chapter still needs cast detection (Chapter 2). Retry to continue.';
    const store = makeIncludeStore();
    runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError(message, 'cast_incomplete'));
    renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    expect(await screen.findByText(`Re-analysis failed: ${message}`)).toBeInTheDocument();
    expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, true);
    expect(store.getState().analysis.activeStream).toBeNull();
  });

  /* #3774 — the server refuses an Exclude with 409 `book_busy` while a job is
     registered; `realSetChapterExcluded` rejects with `new Error(<sentence>)`.
     The sentence must reach the user (a warn toast) and the row must not change. */
  it('#3774 an Exclude refused with the 409 book_busy sentence shows it as a toast and leaves the row alone', async () => {
    const busy = 'This book is busy (rendering audio). Stop it or wait for it to finish, then exclude chapters.';
    const store = makeIncludeStore();
    setChapterExcludedSpy.mockRejectedValueOnce(new Error(busy));
    renderInclude(store);
    // Chapter 2 is queued: its expanded panel carries Exclude.
    fireEvent.click(screen.getByText('Chapter 2'));
    fireEvent.click(screen.getAllByRole('button', { name: /^Exclude$/i }).at(-1)!);
    await waitFor(() =>
      expect(store.getState().notifications.toasts).toEqual([
        expect.objectContaining({ kind: 'warn', message: busy, dedupeKey: 'gen-exclude-failed' }),
      ]),
    );
    expect(setChapterExcludedSpy).toHaveBeenCalledWith('b1', 2, true);
    expect(store.getState().chapters.chapters.find((c) => c.id === 2)?.excluded).toBeFalsy();
  });

  it('#3919 excluding the chapter of a queued preview clears the preview and says why', async () => {
    const store = makeIncludeStore();
    store.dispatch(
      uiActions.setPreviewRegen({
        characterId: 'marlow',
        previewChapterId: 2,
        remainingChapterIds: [3],
        reason: 'voice',
        note: '',
        bookId: 'b1',
      }),
    );
    renderInclude(store);
    fireEvent.click(screen.getByText('Chapter 2'));
    fireEvent.click(screen.getAllByRole('button', { name: /^Exclude$/i }).at(-1)!);
    await waitFor(() => expect(store.getState().chapters.chapters.find((c) => c.id === 2)?.excluded).toBe(true));
    expect(store.getState().ui.previewRegen).toBeNull();
    expect(store.getState().notifications.toasts).toEqual([
      expect.objectContaining({ kind: 'warn', dedupeKey: 'gen-preview-cleared', message: expect.stringMatching(/preview/i) }),
    ]);
  });

  it('#3919 excluding another chapter leaves a queued preview alone', async () => {
    const store = makeIncludeStore();
    store.dispatch(
      uiActions.setPreviewRegen({
        characterId: 'marlow',
        previewChapterId: 1,
        remainingChapterIds: [2],
        reason: 'voice',
        note: '',
        bookId: 'b1',
      }),
    );
    renderInclude(store);
    fireEvent.click(screen.getByText('Chapter 2'));
    fireEvent.click(screen.getAllByRole('button', { name: /^Exclude$/i }).at(-1)!);
    await waitFor(() => expect(store.getState().chapters.chapters.find((c) => c.id === 2)?.excluded).toBe(true));
    expect(store.getState().ui.previewRegen).not.toBeNull();
  });

  it("#3919 excluding a chapter leaves another book's preview of the same chapter id alone", async () => {
    const store = makeIncludeStore();
    store.dispatch(
      uiActions.setPreviewRegen({
        characterId: 'marlow',
        previewChapterId: 2,
        remainingChapterIds: [2, 3],
        reason: 'voice',
        note: '',
        bookId: 'other-book',
      }),
    );
    renderInclude(store);
    fireEvent.click(screen.getByText('Chapter 2'));
    fireEvent.click(screen.getAllByRole('button', { name: /^Exclude$/i }).at(-1)!);
    await waitFor(() => expect(store.getState().chapters.chapters.find((c) => c.id === 2)?.excluded).toBe(true));
    expect(store.getState().ui.previewRegen).toMatchObject({ bookId: 'other-book', remainingChapterIds: [2, 3] });
    expect(store.getState().notifications.toasts).toEqual([]);
  });

  it('#3919 excluding a chapter a preview would fan out to drops it from the preview', async () => {
    const store = makeIncludeStore();
    store.dispatch(
      uiActions.setPreviewRegen({
        characterId: 'marlow',
        previewChapterId: 1,
        remainingChapterIds: [2, 3],
        reason: 'voice',
        note: '',
        bookId: 'b1',
      }),
    );
    renderInclude(store);
    fireEvent.click(screen.getByText('Chapter 2'));
    fireEvent.click(screen.getAllByRole('button', { name: /^Exclude$/i }).at(-1)!);
    await waitFor(() => expect(store.getState().chapters.chapters.find((c) => c.id === 2)?.excluded).toBe(true));
    expect(store.getState().ui.previewRegen?.remainingChapterIds).toEqual([3]);
  });

  it('cast_incomplete on Re-analyse shows the server message on the row and leaves no snapshot', async () => {
    const message = 'Phase 0a covers 1 of 2 chapters — run main analysis to detect the rest before stage1 can finalise.';
    const store = makeIncludeStore();
    runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError(message, 'cast_incomplete'));
    renderInclude(store);
    fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
    fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
    expect(await screen.findByText(`Re-analysis failed: ${message}`)).toBeInTheDocument();
    expect(store.getState().analysis.activeStream).toBeNull();
  });

  /* #3084 pass-3 — a reasoning overflow from a subset run must leave exactly
     one persistent toast carrying the structured fixes, whichever subscriber
     (this view's own stream vs the middleware's) sees the terminal frame
     first. The middleware pushes the toast only from its HALTED hook, so a
     view catch that CLEARs without halting first (view-first order) lost it. */
  describe('reasoning overflow leaves one persistent fixes toast (both frame orders)', () => {
    const FIXES = [{ label: 'Switch to a different analyzer model' }];
    const makeErr = (code: string) => {
      const err = new AnalysisError('Analyzer ran out of reasoning room.', code);
      (err as unknown as { fixes: unknown }).fixes = code === 'analyzer-reasoning-overflow' ? FIXES : undefined;
      return err;
    };

    type Entry = 'reanalyse' | 'include';
    async function run(entry: Entry, code: string, order: 'view-first' | 'middleware-first') {
      const store = makeIncludeStore({ withMiddleware: true });
      const rejecters: Array<(e: unknown) => void> = [];
      runAnalysisForChaptersSpy.mockImplementation(
        () => new Promise((_res, rej) => rejecters.push(rej)),
      );
      renderInclude(store);
      if (entry === 'reanalyse') {
        fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
        fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      } else {
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      }
      // First tick is the middleware's proof-of-life: it opens its own subscribe stream.
      await waitFor(() => expect(rejecters).toHaveLength(1));
      act(() => {
        store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', phaseId: 0, lastTickAt: Date.now() }));
      });
      await waitFor(() => expect(rejecters).toHaveLength(2));
      const [viewReject, mwReject] = rejecters;
      const first = order === 'view-first' ? viewReject : mwReject;
      const second = order === 'view-first' ? mwReject : viewReject;
      await act(async () => {
        first(makeErr(code));
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        second(makeErr(code));
        await new Promise((r) => setTimeout(r, 0));
      });
      await screen.findByText(/Re-analysis failed/i);
      return store;
    }

    for (const entry of ['reanalyse', 'include'] as const) {
      for (const order of ['view-first', 'middleware-first'] as const) {
        it(`${entry}, ${order}: exactly one toast carrying the fixes`, async () => {
          const store = await run(entry, 'analyzer-reasoning-overflow', order);
          const toasts = store.getState().notifications.toasts;
          expect(toasts).toHaveLength(1);
          expect(toasts[0].fixes).toEqual(FIXES);
        });
      }
    }

    it('control: a non-overflow failure still pushes no toast from the view and clears the snapshot', async () => {
      const store = await run('reanalyse', 'analyzer_offline', 'view-first');
      expect(store.getState().analysis.activeStream).toBeNull();
      expect(store.getState().notifications.toasts.filter((t) => t.fixes?.length)).toHaveLength(0);
    });
  });

  it('on success, merges sentences into the manuscript slice, characters into cast, and clears the row excluded flag', async () => {
    const store = makeIncludeStore();
    setChapterExcludedSpy.mockResolvedValue({
      id: 3,
      title: 'Chapter 3',
      slug: '03-chapter-3',
      excluded: false,
    });
    runAnalysisForChaptersSpy.mockResolvedValue(subsetResponse);

    renderInclude(store);
    const btn = await screen.findByRole('button', { name: /\+ Include in book/i });
    fireEvent.click(btn);

    /* Wait for the row to transition out of the excluded variant —
       the slice change is the load-bearing signal that the merge ran. */
    await screen.findByText('14 words · 3 lines · 2 speakers'); // chapter 1 still renders normally
    const state = store.getState();
    expect(state.chapters.chapters.find((c) => c.id === 3)?.excluded).toBeUndefined();
    /* Manuscript merge — pre-fix this stayed as the original 4 sentences. */
    const ch3Sentences = state.manuscript.sentences.filter((s) => s.chapterId === 3);
    expect(ch3Sentences).toHaveLength(2);
    expect(ch3Sentences.map((s) => s.characterId).sort()).toEqual(['narrator', 'wren']);
    /* Cast merge — wren is a newly-detected character. */
    expect(state.cast.characters.some((c) => c.id === 'wren')).toBe(true);
    /* Chapter characters map populated for ch3 — the row will render
       wren + narrator as queued speakers on the next paint. */
    const ch3 = state.chapters.chapters.find((c) => c.id === 3);
    expect(ch3?.characters).toMatchObject({ narrator: 'queued', wren: 'queued' });
  });

  it('moves the subset bar off the floor on a heartbeat + shows live elapsed/throughput', async () => {
    const store = makeIncludeStore();
    setChapterExcludedSpy.mockResolvedValue({
      id: 3,
      title: 'Chapter 3',
      slug: '03-chapter-3',
      excluded: false,
    });
    /* Capture the opts to invoke onPhase/onHeartbeat synchronously after the
       click, and return a never-resolving promise so the row stays in the
       running variant for assertion. */
    let capturedOpts:
      | {
          onPhase?: (e: { phaseId: number; progress: number }) => void;
          onHeartbeat?: (e: {
            phaseId: number;
            receivedBytes: number;
            charsPerSec: number;
            elapsedMs: number;
            sinceLastChunkMs: number;
          }) => void;
        }
      | undefined;
    runAnalysisForChaptersSpy.mockImplementation((_id, _ids, opts) => {
      capturedOpts = opts;
      return new Promise(() => {});
    });

    renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    await screen.findByRole('button', { name: /Cancel/i });

    /* For a single-chapter subset the server's coarse progress is ~2% the whole
       phase — the old bug. The row maps it and floors at 2% until a heartbeat. */
    capturedOpts?.onPhase?.({ phaseId: 0, progress: 0.02 });
    expect(
      await screen.findByText(/Re-analyzing — Detecting characters \(Phase 0a\)/i),
    ).toBeInTheDocument();
    expect(screen.getByText('2%')).toBeInTheDocument();

    /* A streaming heartbeat moves the bar within the detect band and surfaces
       the live elapsed + throughput readout (8s @ 6s tau → ~30%). */
    capturedOpts?.onHeartbeat?.({
      phaseId: 0,
      receivedBytes: 2048,
      charsPerSec: 512,
      elapsedMs: 8000,
      sinceLastChunkMs: 500,
    });
    expect(await screen.findByText('30%')).toBeInTheDocument();
    expect(screen.getByText(/0:08/)).toBeInTheDocument();
    expect(screen.getByText(/512 chars\/s/)).toBeInTheDocument();
    expect(screen.queryByText('2%')).not.toBeInTheDocument();
  });

  it('Cancel aborts the underlying signal and reverts the row to the idle Include CTA', async () => {
    const store = makeIncludeStore();
    setChapterExcludedSpy.mockResolvedValue({
      id: 3,
      title: 'Chapter 3',
      slug: '03-chapter-3',
      excluded: false,
    });
    let capturedSignal: AbortSignal | undefined;
    runAnalysisForChaptersSpy.mockImplementation((_id, _ids, opts) => {
      capturedSignal = (opts as { signal?: AbortSignal })?.signal;
      return new Promise((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          const err: Error & { name: string } = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    const cancelBtn = await screen.findByRole('button', { name: /Cancel/i });
    fireEvent.click(cancelBtn);

    expect(capturedSignal?.aborted).toBe(true);
    /* Row reverts to idle — Include CTA is back. */
    expect(await screen.findByRole('button', { name: /\+ Include in book/i })).toBeInTheDocument();
  });

  /* #3774 — the server's subset job is sticky and holds the book's `analysis`
     lease until it settles; an Exclude is refused (409 `book_busy`) meanwhile.
     Cancel must stop the job, wait for the lease to release, then re-exclude.
     The mock models the sticky job: the re-exclude is refused until the stop
     has been requested AND two further polls have passed. */
  describe('#3774 — Include → Cancel stops the server job, waits, then re-excludes', () => {
    const busy = 'This book is busy (analysing). Stop it or wait for it to finish, then exclude chapters.';
    const busyErr = () => Object.assign(new Error(busy), { code: 'book_busy' });

    function stickyJob(): void {
      let polls = 0;
      setChapterExcludedSpy.mockImplementation(async (_b: string, id: number, excluded: boolean) => {
        if (excluded) {
          const stopped = pauseAnalysisSpy.mock.calls.length > 0;
          if (!stopped || polls++ < 2) throw busyErr();
        }
        return { id, title: '', slug: '', excluded };
      });
      runAnalysisForChaptersSpy.mockImplementation((_id, _ids, opts) => {
        const signal = (opts as { signal?: AbortSignal }).signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const err: Error & { name: string } = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });
    }

    /* Fake timers on the two waiting tests: a failure then surfaces as a NAMED
       assertion (the bounded waitFor below is shorter than the test timeout) and
       the retry loop's pending timer is dropped with the fake clock, so it can
       never keep calling the module-level spies into a later test. */
    it('calls the stop endpoint, retries the refused re-exclude until the job settles, and ends excluded', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const store = makeIncludeStore();
        stickyJob();
        renderInclude(store);
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
        fireEvent.click(await screen.findByRole('button', { name: /Cancel/i }));
        await vi.advanceTimersByTimeAsync(3000);

        await waitFor(
          () => expect(store.getState().chapters.chapters.find((c) => c.id === 3)?.excluded).toBe(true),
          { timeout: 1000 },
        );
        expect(pauseAnalysisSpy).toHaveBeenCalledWith({ manuscriptId: 'm1' });
        const excludeCalls = setChapterExcludedSpy.mock.calls.filter((c) => c[2] === true);
        expect(excludeCalls.length).toBe(3); // two refused (job still holding its lease), one accepted
        /* the first refused re-exclude came after the stop request */
        expect(pauseAnalysisSpy.mock.invocationCallOrder[0]).toBeLessThan(
          setChapterExcludedSpy.mock.invocationCallOrder[1],
        );
        expect(store.getState().notifications.toasts).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    /* #3774 pass-2 B — the server's stop is manuscript-wide (it also aborts
       another chapter's subset run), so Cancel only sends it once this
       include's subset request was actually sent. A Cancel while the include
       POST is still in flight must not. */
    it('Cancel while the include POST is still in flight does not send the manuscript-wide stop, and still rolls back', async () => {
      const store = makeIncludeStore();
      let resolveInclude!: (v: unknown) => void;
      setChapterExcludedSpy.mockImplementation((_b: string, id: number, excluded: boolean) =>
        excluded
          ? Promise.resolve({ id, title: '', slug: '', excluded })
          : new Promise((r) => (resolveInclude = r)),
      );
      /* a real fetch rejects at once when handed an already-aborted signal */
      runAnalysisForChaptersSpy.mockImplementation((_m, _ids, opts) => {
        const signal = (opts as { signal: AbortSignal }).signal;
        return signal.aborted
          ? Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          : new Promise(() => {});
      });
      renderInclude(store);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      fireEvent.click(await screen.findByRole('button', { name: /Cancel/i }));
      await act(async () => resolveInclude({ id: 3, title: '', slug: '', excluded: false }));

      await waitFor(
        () => expect(store.getState().chapters.chapters.find((c) => c.id === 3)?.excluded).toBe(true),
        { timeout: 1000 },
      );
      expect(pauseAnalysisSpy).not.toHaveBeenCalled();
      expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, true);
    });

    it('a job that never settles surfaces the server sentence as a toast and leaves the chapter included', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const store = makeIncludeStore();
        setChapterExcludedSpy.mockImplementation(async (_b: string, id: number, excluded: boolean) => {
          if (excluded) throw busyErr();
          return { id, title: '', slug: '', excluded };
        });
        runAnalysisForChaptersSpy.mockImplementation((_id, _ids, opts) => {
          const signal = (opts as { signal?: AbortSignal }).signal;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              const err: Error & { name: string } = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        });
        renderInclude(store);
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
        fireEvent.click(await screen.findByRole('button', { name: /Cancel/i }));
        await vi.advanceTimersByTimeAsync(60_000);
        await waitFor(() =>
          expect(store.getState().notifications.toasts).toEqual([
            expect.objectContaining({
              kind: 'warn',
              message: expect.stringContaining(busy),
              dedupeKey: 'gen-include-rollback-failed',
            }),
          ]),
        );
        /* #3774 — the give-up names the chapter, and the row carries a gap note. */
        expect(store.getState().notifications.toasts[0].message).toContain('Chapter 3');
        expect(store.getState().chapters.analysisGapById?.[3]?.message).toContain('still included');
        expect(store.getState().chapters.chapters.find((c) => c.id === 3)?.excluded).not.toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a failed run whose rollback also fails keeps the 'still included' note, with the run's own error beside it", async () => {
      const store = makeIncludeStore();
      setChapterExcludedSpy.mockImplementation(async (_b: string, id: number, excluded: boolean) => {
        if (excluded) throw new Error('The workspace is read-only.');
        return { id, title: '', slug: '', excluded };
      });
      runAnalysisForChaptersSpy.mockRejectedValueOnce(new Error('analyzer offline'));
      renderInclude(store);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(store.getState().chapters.analysisGapById?.[3]).toBeDefined());
      await screen.findByText(/analyzer offline/);
      const gap = store.getState().chapters.analysisGapById?.[3]?.message ?? '';
      expect(gap).toContain('still included');
      expect(gap).toContain('analyzer offline');
      expect(store.getState().chapters.chapters.find((c) => c.id === 3)?.excluded).not.toBe(true);
    });

    it('a failed run waits out the lease the same way (no stop request) and then re-excludes', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const store = makeIncludeStore();
        let polls = 0;
        setChapterExcludedSpy.mockImplementation(async (_b: string, id: number, excluded: boolean) => {
          if (excluded && polls++ < 1) throw busyErr();
          return { id, title: '', slug: '', excluded };
        });
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new Error('analyzer offline'));
        renderInclude(store);
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
        await vi.advanceTimersByTimeAsync(3000);
        /* chapter 3 starts excluded, so wait for the 2nd exclude attempt (the
           accepted retry) before reading the slice. */
        await waitFor(
          () => expect(setChapterExcludedSpy.mock.calls.filter((c) => c[2] === true).length).toBe(2),
          { timeout: 1000 },
        );
        await waitFor(
          () => expect(store.getState().chapters.chapters.find((c) => c.id === 3)?.excluded).toBe(true),
          { timeout: 1000 },
        );
        expect(pauseAnalysisSpy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('the give-up is not announced once the view has unmounted (the server calls still ran)', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const store = makeIncludeStore();
        setChapterExcludedSpy.mockImplementation(async (_b: string, id: number, excluded: boolean) => {
          if (excluded) throw busyErr();
          return { id, title: '', slug: '', excluded };
        });
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new Error('analyzer offline'));
        const view = renderInclude(store);
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
        await waitFor(
          () => expect(setChapterExcludedSpy.mock.calls.filter((c) => c[2] === true).length).toBeGreaterThan(0),
          { timeout: 1000 },
        );
        view.unmount();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(setChapterExcludedSpy.mock.calls.filter((c) => c[2] === true).length).toBeGreaterThan(2);
        expect(store.getState().notifications.toasts).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('on error, surfaces the message inline with a Retry button that re-runs the subset call', async () => {
    const store = makeIncludeStore();
    setChapterExcludedSpy.mockResolvedValue({
      id: 3,
      title: 'Chapter 3',
      slug: '03-chapter-3',
      excluded: false,
    });
    runAnalysisForChaptersSpy.mockRejectedValueOnce(new Error('analyzer offline'));

    renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    expect(await screen.findByText(/Re-analysis failed: analyzer offline/i)).toBeInTheDocument();

    /* Stub a successful second attempt and click Retry. */
    runAnalysisForChaptersSpy.mockResolvedValueOnce(subsetResponse);
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    /* runAnalysisForChapters should have been invoked TWICE — once on
       the failing click, once on Retry. */
    await screen.findByRole('button', { name: /\+ Include in book/i }).catch(() => {
      /* If the row already morphed into a non-excluded state, the
         Include CTA won't be findable — which is also a valid
         success signal. Either way the spy count is the assertion. */
    });
    expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(2);
  });

  it('#3202 on subset_in_progress (Include flow), surfaces the server message instead of a generic failure', async () => {
    const store = makeIncludeStore();
    setChapterExcludedSpy.mockResolvedValue({
      id: 3,
      title: 'Chapter 3',
      slug: '03-chapter-3',
      excluded: false,
    });
    runAnalysisForChaptersSpy.mockRejectedValueOnce(
      new AnalysisError(
        'A different subset re-analysis is already in progress for this manuscript: Chapter 5.',
        'subset_in_progress',
      ),
    );

    renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    expect(
      await screen.findByText(
        /^A different subset re-analysis is already in progress for this manuscript: Chapter 5\.$/i,
      ),
    ).toBeInTheDocument();
  });

  it('with a local analyzer selected and a generation stream alive, surfaces the pause-to-analyse modal before firing subset analysis', async () => {
    const store = makeIncludeStore({
      selectedModel: 'qwen3.5:4b',
      activeStream: { bookId: 'other-book', modelKey: 'coqui-xtts-v2' },
    });
    setChapterExcludedSpy.mockResolvedValue({
      id: 3,
      title: 'Chapter 3',
      slug: '03-chapter-3',
      excluded: false,
    });
    runAnalysisForChaptersSpy.mockResolvedValue(subsetResponse);

    renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    /* Modal appears — subset analysis has NOT been called yet. */
    expect(await screen.findByText(/Pause audio generation to analyse\?/i)).toBeInTheDocument();
    expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();

    /* Confirm — should halt the active generation (haltActiveGeneration:
       requestStreamHalt + setQueuePaused, unit-tested in queue-thunks.test.ts)
       and only THEN kick off the subset analysis call. */
    fireEvent.click(screen.getByRole('button', { name: /Pause and analyse/i }));
    await screen.findByRole('button', { name: /Cancel/i }).catch(() => null);
    expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1);
  });

  it('with a remote analyzer selected, skips the modal and runs subset analysis immediately', async () => {
    const store = makeIncludeStore({
      selectedModel: 'gemini-2.5-flash',
      activeStream: { bookId: 'other-book', modelKey: 'coqui-xtts-v2' },
    });
    setChapterExcludedSpy.mockResolvedValue({
      id: 3,
      title: 'Chapter 3',
      slug: '03-chapter-3',
      excluded: false,
    });
    runAnalysisForChaptersSpy.mockResolvedValue(subsetResponse);

    renderInclude(store);
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
    await screen.findByRole('button', { name: /Cancel/i }).catch(() => null);

    /* No pause-modal in the DOM, and the analysis spy fired right away. */
    expect(screen.queryByText(/Pause audio generation to analyse\?/i)).toBeNull();
    expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1);
  });

  /* #3435 decision F / O2 — a chapter whose analysis did not finish (the
     book-state's unattributedChapterIds / failedChapterErrors, carried into
     chapters.analysisGapById by the layout) gets a note and a Re-analyse
     control on its Generate row, whatever its generation state. */
  describe('#3435 — unfinished chapters and resume_required', () => {
    const failedChapter2: Chapter = { ...chapter2, state: 'failed', errorReason: 'Synthesis broke.' };
    function renderRows(store: ReturnType<typeof makeIncludeStore>, rows: Chapter[]) {
      store.dispatch(chaptersSlice.actions.setChapters(rows));
      return render(
        <Provider store={store}>
          <HostedGenerationView
            chapters={rows}
            characters={characters}
            paused
            title="the Coalfall Commission"
            bookId="b1"
            modelKey="coqui-xtts-v2"
            onRegenerate={() => {}}
            onRegenerateBook={() => {}}
            onRegenerateCharacterInChapter={() => {}}
            onPreview={() => {}}
          />
        </Provider>,
      );
    }

    it('Decision F / O2: Generate view shows "Analysis didn\'t finish for this chapter." and a Re-analyse control for a chapter in analysisGapById — on a queued row and on a generation-failed row with an errorReason, which have no Re-analyse today', async () => {
      for (const row of [chapter2, failedChapter2]) {
        const store = makeIncludeStore();
        store.dispatch(
          chaptersSlice.actions.setAnalysisGap({ chapterId: 2, message: "Analysis didn't finish for this chapter." }),
        );
        runAnalysisForChaptersSpy.mockReturnValue(new Promise(() => {}));
        const { unmount } = renderRows(store, [chapter1, row, ch3Excluded]);
        expect(screen.getByText("Analysis didn't finish for this chapter.")).toBeInTheDocument();
        const btn = screen.getByTestId('chapter-row-2-reanalyse');
        expect(btn).not.toBeDisabled();
        fireEvent.click(btn);
        fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
        expect(runAnalysisForChaptersSpy).toHaveBeenLastCalledWith('m1', [2], expect.anything());
        unmount();
        runAnalysisForChaptersSpy.mockReset();
      }
    });

    it('a chapter with no gap gets no analysis note (queued row: no Re-analyse, as today)', () => {
      const store = makeIncludeStore();
      renderRows(store, [chapter1, chapter2, ch3Excluded]);
      expect(screen.queryByText("Analysis didn't finish for this chapter.")).not.toBeInTheDocument();
      expect(screen.queryByTestId('chapter-row-2-reanalyse')).not.toBeInTheDocument();
    });

    /* #5145 - a refusal naming a chapter that is not rendered yet: its row has no Re-analyse of its own,
       so the refusal's sentence becomes that row's analysis-gap note, which offers one. */
    it('a chapter_analysis_mismatch refusal naming a not-yet-rendered chapter gives that row a gap note with a Re-analyse that sends the subset request for it', async () => {
      const sentence =
        'The saved analysis of chapter 2 ("Chapter 2") does not match its text. Re-analyse that chapter from the Generate screen to rebuild it.';
      const store = makeIncludeStore();
      runAnalysisForChaptersSpy.mockRejectedValueOnce(
        Object.assign(new AnalysisError(sentence, 'chapter_analysis_mismatch'), { chapterId: 2 }),
      );
      renderRows(store, [chapter1, chapter2, ch3Excluded]);
      expect(screen.queryByTestId('chapter-row-2-reanalyse')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      // The named row carries the sentence and the control ...
      const gap = await screen.findByTestId('chapter-row-2-analysis-gap');
      expect(within(gap).getByText(sentence)).toBeInTheDocument();
      expect(store.getState().chapters.analysisGapById?.[2]).toEqual({ message: sentence });
      // ... and the clicked row is not marked as a failed re-analysis.
      expect(store.getState().chapters.analysisGapById?.[1]).toBeUndefined();
      expect(screen.queryByText(/Re-analysis failed/)).not.toBeInTheDocument();
      // Clicking it sends the subset request for the NAMED chapter.
      runAnalysisForChaptersSpy.mockReturnValue(new Promise(() => {}));
      fireEvent.click(screen.getByTestId('chapter-row-2-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      expect(runAnalysisForChaptersSpy).toHaveBeenLastCalledWith('m1', [2], expect.anything());
    });

    it('a successful Re-analyse of the named chapter clears the mismatch note on its row', async () => {
      const store = makeIncludeStore();
      runAnalysisForChaptersSpy.mockRejectedValueOnce(
        Object.assign(new AnalysisError('Mismatch sentence.', 'chapter_analysis_mismatch'), { chapterId: 2 }),
      );
      renderRows(store, [chapter1, chapter2, ch3Excluded]);
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      await screen.findByTestId('chapter-row-2-analysis-gap');
      runAnalysisForChaptersSpy.mockResolvedValueOnce(subsetResponse);
      fireEvent.click(screen.getByTestId('chapter-row-2-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      await waitFor(() => expect(store.getState().chapters.analysisGapById?.[2]).toBeUndefined());
      expect(runAnalysisForChaptersSpy).toHaveBeenLastCalledWith('m1', [2], expect.anything());
    });

    it('a chapter_analysis_mismatch refusal with no chapterId puts no gap on any row', async () => {
      const store = makeIncludeStore();
      runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError('Mismatch.', 'chapter_analysis_mismatch'));
      renderRows(store, [chapter1, chapter2, ch3Excluded]);
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      expect(await screen.findByText('Mismatch.')).toBeInTheDocument();
      expect(store.getState().chapters.analysisGapById ?? {}).toEqual({});
    });

    it('a Re-analyse result clears the gap; a failure sets it', async () => {
      const store = makeIncludeStore();
      store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 1, message: 'It failed before.' }));
      runAnalysisForChaptersSpy.mockResolvedValueOnce(subsetResponse);
      const { unmount } = renderInclude(store);
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      await waitFor(() => expect(store.getState().chapters.analysisGapById?.[1]).toBeUndefined());
      unmount();

      const store2 = makeIncludeStore();
      runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError('The analyzer timed out.', 'analyzer-timeout'));
      renderInclude(store2);
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      await waitFor(() =>
        expect(store2.getState().chapters.analysisGapById?.[1]).toEqual({ message: 'The analyzer timed out.' }),
      );
    });

    /* #3435 final review C1 — a failed Re-analyse lands in the errored row that
       offers Retry. That Retry must re-run the Re-analyse, never the Include
       flow: the Include flow's rollback re-excludes the chapter, and the server
       deletes an excluded chapter's audio and segments. */
    describe('C1 — Retry after a failed Re-analyse never re-excludes the chapter', () => {
      const refusal = 'The analysis on this book is still stopping. Try again in a moment.';
      function rejectOnAbort() {
        return (_m: string, _ids: number[], opts: { signal: AbortSignal }) =>
          new Promise((_res, rej) => {
            opts.signal.addEventListener('abort', () =>
              rej(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            );
          });
      }
      async function failReanalyse(err: Error) {
        runAnalysisForChaptersSpy.mockRejectedValueOnce(err);
        fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
        fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
        return screen.findByRole('button', { name: /Retry/i });
      }

      it('a refused Re-analyse, retried and refused again, never calls setChapterExcluded(…, true)', async () => {
        const store = makeIncludeStore();
        renderInclude(store);
        const retry = await failReanalyse(new AnalysisError(refusal, 'main_analysis_running'));
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError(refusal, 'main_analysis_running'));
        fireEvent.click(retry);
        await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(2));
        await screen.findByRole('button', { name: /Retry/i });
        expect(runAnalysisForChaptersSpy.mock.calls[1][1]).toEqual([1]);
        expect(setChapterExcludedSpy).not.toHaveBeenCalledWith('b1', 1, true);
        expect(setChapterExcludedSpy).not.toHaveBeenCalled();
      });

      it('Cancel during a Re-analyse Retry never calls setChapterExcluded(…, true)', async () => {
        const store = makeIncludeStore();
        renderInclude(store);
        const retry = await failReanalyse(new AnalysisError('The analyzer timed out.', 'analyzer-timeout'));
        runAnalysisForChaptersSpy.mockImplementationOnce(rejectOnAbort());
        fireEvent.click(retry);
        fireEvent.click(await screen.findByRole('button', { name: /Cancel/i }));
        await waitFor(() => expect(screen.queryByRole('button', { name: /Cancel/i })).not.toBeInTheDocument());
        expect(setChapterExcludedSpy).not.toHaveBeenCalled();
      });

      it('a Re-analyse blocked by another chapter\'s cast (cast_incomplete), retried, never excludes the chapter', async () => {
        const message = 'Phase 0 paused — 1 chapter still needs cast detection (Chapter 2). Retry to continue.';
        const store = makeIncludeStore();
        renderInclude(store);
        const retry = await failReanalyse(new AnalysisError(message, 'cast_incomplete'));
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError(message, 'cast_incomplete'));
        fireEvent.click(retry);
        await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(2));
        await screen.findByRole('button', { name: /Retry/i });
        expect(setChapterExcludedSpy).not.toHaveBeenCalled();
      });

      it('control: an Include that fails, retried and failing again, still rolls the include back each time', async () => {
        const store = makeIncludeStore();
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError('The analyzer timed out.', 'analyzer-timeout'));
        renderInclude(store);
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
        const retry = await screen.findByRole('button', { name: /Retry/i });
        expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, true);
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError('The analyzer timed out.', 'analyzer-timeout'));
        fireEvent.click(retry);
        await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(2));
        await screen.findByRole('button', { name: /Retry/i });
        expect(setChapterExcludedSpy.mock.calls.map((c) => c[2])).toEqual([false, true, false, true]);
      });

      it('an Include whose rollback failed (chapter still included), retried and failing again, is not re-excluded by the Retry', async () => {
        const store = makeIncludeStore();
        setChapterExcludedSpy.mockImplementation(async (_b: string, _id: number, excluded: boolean) => {
          if (excluded) throw new Error('rollback failed');
          return { id: 3, title: 'Chapter 3', slug: '03-chapter-3', excluded: false };
        });
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError('The analyzer timed out.', 'analyzer-timeout'));
        renderInclude(store);
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
        const retry = await screen.findByRole('button', { name: /Retry/i });
        expect(store.getState().chapters.chapters.find((c) => c.id === 3)?.excluded).toBeFalsy();
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError('The analyzer timed out.', 'analyzer-timeout'));
        fireEvent.click(retry);
        await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(2));
        await screen.findByRole('button', { name: /Retry/i });
        expect(setChapterExcludedSpy.mock.calls.map((c) => c[2])).toEqual([false, true, false]);
      });

      it('a refusal reads as a neutral notice, not "Re-analysis failed"', async () => {
        const store = makeIncludeStore();
        renderInclude(store);
        await failReanalyse(new AnalysisError(refusal, 'main_analysis_running'));
        expect(screen.getByText(refusal)).toBeInTheDocument();
        expect(screen.queryByText(/Re-analysis failed/)).not.toBeInTheDocument();
      });
    });

    /* #3435 final review M3 — gap bookkeeping on the soft stops. */
    describe('M3 — soft stops leave the gap as the server left it', () => {
      it('a Re-analyse blocked by another chapter cast (cast_incomplete) sets no gap: Phase 1 never ran, the take is untouched', async () => {
        const message = 'Phase 0 paused — 1 chapter still needs cast detection (Chapter 2). Retry to continue.';
        const store = makeIncludeStore();
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError(message, 'cast_incomplete'));
        renderInclude(store);
        fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
        fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
        await screen.findByRole('button', { name: /Retry/i });
        expect(store.getState().chapters.analysisGapById?.[1]).toBeUndefined();
      });

      it('resume_required with no Phase 1 frame (S8: nothing attributed) keeps the gap', async () => {
        const store = makeIncludeStore();
        store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 1, message: 'It failed before.' }));
        runAnalysisForChaptersSpy.mockImplementationOnce(
          async (_m: string, _ids: number[], opts: { onPhase?: (p: { phaseId: number; progress: number }) => void }) => {
            opts.onPhase?.({ phaseId: 0, progress: 1 });
            throw new AnalysisError('Cast detection finished. Resume the analysis to attribute the book.', 'resume_required');
          },
        );
        renderInclude(store);
        fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
        fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
        await waitFor(() => expect(store.getState().analysis.activeStream).toMatchObject({ haltCode: 'resume_required' }));
        expect(store.getState().chapters.analysisGapById?.[1]).toEqual({ message: 'It failed before.' });
      });

      type Opts = {
        onPhase?: (p: { phaseId: number; progress: number }) => void;
        onChapterFailed?: (f: { chapterId: number; message: string }) => void;
      };
      /** A subset run that sends a Phase-`phase` frame, optionally flags the
          target, then ends with `end` (a response, or an error to throw). */
      const scripted =
        (target: number, phase: 0 | 1, flag: string | null, end: unknown) =>
        async (_m: string, _ids: number[], opts: Opts) => {
          opts.onPhase?.({ phaseId: phase, progress: 1 });
          if (flag) opts.onChapterFailed?.({ chapterId: target, message: flag });
          if (end instanceof Error) throw end;
          return end;
        };
      const s8 = () => new AnalysisError('Cast detection finished. Resume the analysis.', 'resume_required');
      const s14 = () => new AnalysisError('Chapter re-analysed. Chapter 2 still needs attribution.', 'resume_required');
      async function include(store: ReturnType<typeof makeIncludeStore>) {
        renderInclude(store);
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      }
      async function reanalyse(store: ReturnType<typeof makeIncludeStore>) {
        renderInclude(store);
        fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
        fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      }
      const gapOf = (store: ReturnType<typeof makeIncludeStore>, id: number) =>
        store.getState().chapters.analysisGapById?.[id];

      it('Include: resume_required with no Phase 1 frame (S8) keeps the gap', async () => {
        const store = makeIncludeStore();
        store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 3, message: 'It failed before.' }));
        runAnalysisForChaptersSpy.mockImplementationOnce(scripted(3, 0, null, s8()));
        await include(store);
        await waitFor(() => expect(store.getState().analysis.activeStream).toMatchObject({ haltCode: 'resume_required' }));
        expect(gapOf(store, 3)).toEqual({ message: 'It failed before.' });
      });

      it('Include: resume_required after a Phase 1 frame (S14) clears the gap', async () => {
        const store = makeIncludeStore();
        store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 3, message: 'It failed before.' }));
        runAnalysisForChaptersSpy.mockImplementationOnce(scripted(3, 1, null, s14()));
        await include(store);
        await waitFor(() => expect(gapOf(store, 3)).toBeUndefined());
      });

      it('Include: S14 for a target the run flagged (chapter-failed) keeps the gap', async () => {
        const store = makeIncludeStore();
        store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 3, message: 'It failed before.' }));
        runAnalysisForChaptersSpy.mockImplementationOnce(scripted(3, 1, 'Attribution collapsed.', s14()));
        await include(store);
        await waitFor(() => expect(store.getState().analysis.activeStream).toMatchObject({ haltCode: 'resume_required' }));
        expect(gapOf(store, 3)).toEqual({ message: 'It failed before.' });
      });

      it('Re-analyse: S14 for a target the run flagged (chapter-failed) keeps the gap', async () => {
        const store = makeIncludeStore();
        store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 1, message: 'It failed before.' }));
        runAnalysisForChaptersSpy.mockImplementationOnce(scripted(1, 1, 'Attribution collapsed.', s14()));
        await reanalyse(store);
        await waitFor(() => expect(store.getState().analysis.activeStream).toMatchObject({ haltCode: 'resume_required' }));
        expect(gapOf(store, 1)).toEqual({ message: 'It failed before.' });
      });

      it('Re-analyse: a result for a target the run flagged (chapter-failed) leaves a gap with the flag', async () => {
        const store = makeIncludeStore();
        runAnalysisForChaptersSpy.mockImplementationOnce(scripted(1, 1, 'Attribution collapsed.', subsetResponse));
        await reanalyse(store);
        await waitFor(() => expect(gapOf(store, 1)).toEqual({ message: 'Attribution collapsed.' }));
      });

      it('Include: a result for a target the run flagged (chapter-failed) leaves a gap with the flag', async () => {
        const store = makeIncludeStore();
        runAnalysisForChaptersSpy.mockImplementationOnce(scripted(3, 1, 'Attribution collapsed.', subsetResponse));
        await include(store);
        await waitFor(() => expect(gapOf(store, 3)).toEqual({ message: 'Attribution collapsed.' }));
      });

      it('Re-analyse: cast_incomplete after the target’s own cast failed sets the gap', async () => {
        const store = makeIncludeStore();
        runAnalysisForChaptersSpy.mockImplementationOnce(
          scripted(1, 0, 'Cast detection failed for this chapter.', new AnalysisError('Phase 0 paused.', 'cast_incomplete')),
        );
        await reanalyse(store);
        await waitFor(() => expect(gapOf(store, 1)).toEqual({ message: 'Cast detection failed for this chapter.' }));
      });

      /* #4031 (A22) - the server refused the Re-analyse before writing anything (a legacy
         cache): the chapter's take is untouched, so it is no analysis gap. */
      it('Re-analyse: analysis_cache_legacy shows the message and sets no gap', async () => {
        const store = makeIncludeStore();
        const msg = "This book's saved analysis is from an older version of Castwright. Run the full analysis again to rebuild it.";
        runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError(msg, 'analysis_cache_legacy'));
        await reanalyse(store);
        expect(await screen.findByText(`Re-analysis failed: ${msg}`)).toBeInTheDocument();
        expect(gapOf(store, 1)).toBeUndefined();
      });

      it('Include: a failed include POST leaves the chapter excluded, with no gap', async () => {
        const store = makeIncludeStore();
        setChapterExcludedSpy.mockRejectedValueOnce(new Error('include failed'));
        await include(store);
        await screen.findByRole('button', { name: /Retry/i });
        expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();
        expect(store.getState().chapters.chapters.find((c) => c.id === 3)?.excluded).toBe(true);
        expect(gapOf(store, 3)).toBeUndefined();
      });

      it('resume_required after a Phase 1 frame (S14: the target was attributed) clears the gap', async () => {
        const store = makeIncludeStore();
        store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 1, message: 'It failed before.' }));
        runAnalysisForChaptersSpy.mockImplementationOnce(
          async (_m: string, _ids: number[], opts: { onPhase?: (p: { phaseId: number; progress: number }) => void }) => {
            opts.onPhase?.({ phaseId: 1, progress: 1 });
            throw new AnalysisError('Chapter 1 re-analysed. Chapter 2 still needs attribution.', 'resume_required');
          },
        );
        renderInclude(store);
        fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
        fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
        await waitFor(() => expect(store.getState().chapters.analysisGapById?.[1]).toBeUndefined());
      });
    });

    it('Generate view: no Include rollback on resume_required — a neutral note with "Open analysis", and a halted snapshot', async () => {
      const message =
        'Chapter 3 re-analysed. Chapter 2 still needs attribution — resume the analysis to finish the book.';
      const store = makeIncludeStore();
      setChapterExcludedSpy.mockReset();
      setChapterExcludedSpy.mockResolvedValue({ id: 3, title: 'Chapter 3', slug: '03-chapter-3', excluded: false });
      runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError(message, 'resume_required'));
      renderInclude(store);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(setChapterExcludedSpy).not.toHaveBeenCalledWith('b1', 3, true);
      expect(screen.getByRole('link', { name: /Open analysis/i })).toHaveAttribute('href', '#/books/b1/analysing');
      expect(store.getState().analysis.activeStream).toMatchObject({ state: 'halted', haltCode: 'resume_required' });
      expect(screen.queryByText(/Re-analysis failed/)).not.toBeInTheDocument();
    });

    it('Generate view: inline "Accept smaller cast" for a shrink re-runs the subset with allowStage1Shrink (an Include re-does the include first)', async () => {
      const store = makeIncludeStore();
      setChapterExcludedSpy.mockReset();
      setChapterExcludedSpy.mockResolvedValue({ id: 3, title: 'Chapter 3', slug: '03-chapter-3', excluded: false });
      runAnalysisForChaptersSpy.mockRejectedValueOnce(
        new AnalysisError('Cast finalisation would drop from 9 to 4 characters.', 'stage1_shrink_refused', undefined, 9, 4),
      );
      renderInclude(store);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      const accept = await screen.findByRole('button', { name: /Accept smaller cast/i });
      /* The include was rolled back, as for any failed include. */
      expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, true);
      runAnalysisForChaptersSpy.mockReturnValueOnce(new Promise(() => {}));
      fireEvent.click(accept);
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(2));
      expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, false);
      expect(runAnalysisForChaptersSpy.mock.calls[1][1]).toEqual([3]);
      expect(runAnalysisForChaptersSpy.mock.calls[1][2]).toMatchObject({ allowStage1Shrink: true });
      /* A shrink is not an analysis gap. */
      expect(store.getState().chapters.analysisGapById?.[3]).toBeUndefined();
    });

    it('Generate view: "Accept smaller cast" on a Re-analyse shrink re-runs that Re-analyse with allowStage1Shrink', async () => {
      const store = makeIncludeStore();
      runAnalysisForChaptersSpy.mockRejectedValueOnce(
        new AnalysisError('Cast finalisation would drop from 9 to 4 characters.', 'stage1_shrink_refused', undefined, 9, 4),
      );
      renderInclude(store);
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      const accept = await screen.findByRole('button', { name: /Accept smaller cast/i });
      runAnalysisForChaptersSpy.mockReturnValueOnce(new Promise(() => {}));
      fireEvent.click(accept);
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(2));
      expect(runAnalysisForChaptersSpy.mock.calls[1][1]).toEqual([1]);
      expect(runAnalysisForChaptersSpy.mock.calls[1][2]).toMatchObject({ allowStage1Shrink: true });
      /* A shrink is not an analysis gap. */
      expect(store.getState().chapters.analysisGapById?.[1]).toBeUndefined();
    });

    it('a failed Include sets no gap on the chapter its rollback re-excluded; a failed rollback leaves it included, with a gap', async () => {
      const store = makeIncludeStore();
      runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError('The analyzer timed out.', 'analyzer-timeout'));
      const { unmount } = renderInclude(store);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      expect(await screen.findByText('Re-analysis failed: The analyzer timed out.')).toBeInTheDocument();
      expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, true);
      expect(store.getState().chapters.analysisGapById?.[3]).toBeUndefined();
      unmount();

      const store2 = makeIncludeStore();
      setChapterExcludedSpy.mockImplementation(async (_b: string, _id: number, excluded: boolean) => {
        if (excluded) throw new Error('rollback failed');
        return { id: 3, title: 'Chapter 3', slug: '03-chapter-3', excluded: false };
      });
      runAnalysisForChaptersSpy.mockRejectedValueOnce(new AnalysisError('The analyzer timed out.', 'analyzer-timeout'));
      renderInclude(store2);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      /* #3774 — the gap keeps the "still included" note and carries the run's error too */
      await waitFor(() =>
        expect(store2.getState().chapters.analysisGapById?.[3]?.message).toMatch(
          /still included.*The analyzer timed out\./,
        ),
      );
    });

    it('the gap note\'s Re-analyse is disabled with a visible "Pause the analysis first" while main is live', () => {
      const store = makeIncludeStore();
      store.dispatch(
        chaptersSlice.actions.setAnalysisGap({ chapterId: 2, message: "Analysis didn't finish for this chapter." }),
      );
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
      renderRows(store, [chapter1, chapter2, ch3Excluded]);
      expect(screen.getByTestId('chapter-row-2-reanalyse')).toBeDisabled();
      expect(
        within(screen.getByTestId('chapter-row-2-analysis-gap')).getByText('Pause the analysis first'),
      ).toBeInTheDocument();
    });
  });

  /* PR #3505 review pass 3 — an Include or a Re-analyse is a request that
     outlives the view (only Cancel aborts it). The cast/chapters/manuscript
     slices hold whichever book is open, and the persistence middleware saves
     them into that book, so a late result must never land in another book's
     slices or touch its analysis snapshot. The server request still runs to
     the end, and an Include's rollback still re-excludes the chapter on the
     server. */
  describe('a late result never writes into another book', () => {
    const hero: Character = { id: 'b-hero', name: 'Hero', role: 'Protagonist', color: 'peach' };
    const villain: Character = { id: 'a-villain', name: 'Villain', role: 'Antagonist', color: 'magenta' };
    const bSnapshot = {
      bookId: 'b2',
      manuscriptId: 'm2',
      engine: 'local',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 0,
      remainingMs: null,
      lastTickAt: 1,
      state: 'running',
      kind: 'main',
    } as AnalysisStreamSnapshot;
    function deferred<T>() {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }
    const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));
    /* Book B opened (its Generate view), hydrated with its own rows: chapter 1
       carries a gap, chapter 3 is included or excluded per test. */
    function openBookB(store: ReturnType<typeof makeIncludeStore>, ch3IsExcluded: boolean) {
      store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'generating' }));
      store.dispatch(
        manuscriptSlice.actions.hydrateFromBookState({
          state: { bookId: 'b2', manuscriptId: 'm2', title: 'Book B' },
          sentences: [{ id: 900, chapterId: 1, characterId: 'b-hero', text: 'B speaks.' }],
        } as any),
      );
      store.dispatch(
        chaptersSlice.actions.setChapters([
          { ...chapter1, title: 'B one' },
          { ...ch3Excluded, title: 'B three', excluded: ch3IsExcluded },
        ]),
      );
      store.dispatch(chaptersSlice.actions.setCurrentBookId('b2'));
      store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 1, message: "B's own gap." }));
      store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 3, message: "B's own gap." }));
      store.dispatch(castSlice.actions.setCharacters([hero]));
      store.dispatch(analysisActions.setActiveStream(bSnapshot));
    }
    const bookView = (store: ReturnType<typeof makeIncludeStore>) => {
      const s = store.getState();
      return {
        cast: s.cast.characters,
        chapters: s.chapters.chapters,
        gaps: s.chapters.analysisGapById,
        currentBookId: s.chapters.currentBookId,
        manuscript: {
          bookId: s.manuscript.bookId,
          manuscriptId: s.manuscript.manuscriptId,
          sentences: s.manuscript.sentences,
        },
        snapshot: s.analysis.activeStream,
      };
    };
    type SubsetOpts = {
      onCastUpdate?: (u: { characters: Character[] }) => void;
      onPhase?: (p: { phaseId: number; progress: number }) => void;
    };
    async function startReanalyse(store: ReturnType<typeof makeIncludeStore>) {
      const run = deferred<typeof subsetResponse>();
      runAnalysisForChaptersSpy.mockReturnValueOnce(run.promise);
      const view = renderInclude(store);
      fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
      fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      const opts = runAnalysisForChaptersSpy.mock.calls[0][2] as SubsetOpts;
      return { run, view, opts };
    }

    it('a Re-analyse result (and its live cast updates) after book B opened leaves B untouched', async () => {
      const store = makeIncludeStore();
      const { run, view, opts } = await startReanalyse(store);
      view.unmount();
      openBookB(store, true);
      const before = bookView(store);
      act(() => opts.onCastUpdate?.({ characters: [villain] }));
      await act(async () => run.resolve(subsetResponse));
      await flush();
      expect(bookView(store)).toEqual(before);
    });

    it.each([
      ['a failure', new AnalysisError('The analyzer timed out.', 'analyzer-timeout')],
      ['a refusal', new AnalysisError('The analysis is still stopping.', 'main_analysis_running')],
      ['a resume_required stop', new AnalysisError('Resume the analysis to finish.', 'resume_required')],
    ])('%s of a Re-analyse after book B opened leaves B untouched (gap, snapshot)', async (_label, err) => {
      const store = makeIncludeStore();
      const { run, view, opts } = await startReanalyse(store);
      /* Phase 1 ran on A: a resume_required then counts as finished. */
      act(() => opts.onPhase?.({ phaseId: 1, progress: 0.5 }));
      view.unmount();
      openBookB(store, true);
      const before = bookView(store);
      await act(async () => run.reject(err));
      await flush();
      expect(bookView(store)).toEqual(before);
    });

    it('an Include whose server calls settle after book B opened leaves B untouched', async () => {
      const store = makeIncludeStore();
      const include = deferred<unknown>();
      setChapterExcludedSpy.mockReturnValueOnce(include.promise);
      const run = deferred<typeof subsetResponse>();
      runAnalysisForChaptersSpy.mockReturnValueOnce(run.promise);
      const view = renderInclude(store);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(setChapterExcludedSpy).toHaveBeenCalledWith('b1', 3, false));
      view.unmount();
      /* B's chapter 3 is excluded: a leaked include would flip it. */
      openBookB(store, true);
      const before = bookView(store);
      await act(async () => include.resolve({ id: 3, title: 'Chapter 3', slug: '03', excluded: false }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      const opts = runAnalysisForChaptersSpy.mock.calls[0][2] as SubsetOpts;
      act(() => opts.onCastUpdate?.({ characters: [villain] }));
      await act(async () => run.resolve(subsetResponse));
      await flush();
      expect(bookView(store)).toEqual(before);
    });

    it.each([
      ['a failure', new AnalysisError('The analyzer timed out.', 'analyzer-timeout'), true],
      ['a refusal', new AnalysisError('The analysis is still stopping.', 'main_analysis_running'), true],
      ['a resume_required stop', new AnalysisError('Resume the analysis to finish.', 'resume_required'), false],
    ])('%s of an Include after book B opened leaves B untouched (a rollback still runs on the server)', async (_label, err, rollsBack) => {
      const store = makeIncludeStore();
      const run = deferred<typeof subsetResponse>();
      runAnalysisForChaptersSpy.mockReturnValueOnce(run.promise);
      const view = renderInclude(store);
      fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      const opts = runAnalysisForChaptersSpy.mock.calls[0][2] as SubsetOpts;
      act(() => opts.onPhase?.({ phaseId: 1, progress: 0.5 }));
      view.unmount();
      /* B's chapter 3 is included: a leaked rollback would exclude it. */
      openBookB(store, false);
      const before = bookView(store);
      await act(async () => run.reject(err));
      await flush();
      if (rollsBack) expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, true);
      else expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, false);
      expect(bookView(store)).toEqual(before);
    });

    it('an Exclude that settles after book B opened leaves B untouched', async () => {
      const store = makeIncludeStore();
      const exclude = deferred<unknown>();
      setChapterExcludedSpy.mockReturnValueOnce(exclude.promise);
      const view = renderInclude(store);
      fireEvent.click(screen.getAllByTitle('Skip this chapter — no audio will be generated for it.')[0]);
      await waitFor(() => expect(setChapterExcludedSpy).toHaveBeenCalledWith('b1', 1, true));
      view.unmount();
      /* B's chapter 1 is included: a leaked exclude would flip it. */
      openBookB(store, false);
      const before = bookView(store);
      await act(async () => exclude.resolve({ id: 1, title: 'Chapter 1', slug: '01', excluded: true }));
      await flush();
      expect(bookView(store)).toEqual(before);
    });

    it.each([
      ['Include', 'include'],
      ['Re-analyse', 'reanalyse'],
    ])('Cancel on A\'s %s from the same view instance after it switched to book B leaves B untouched', async (_label, flow) => {
      const store = makeIncludeStore();
      runAnalysisForChaptersSpy.mockImplementationOnce(
        (_m: string, _ids: number[], o: { signal: AbortSignal }) =>
          new Promise((_res, rej) => {
            o.signal.addEventListener('abort', () =>
              rej(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            );
          }),
      );
      const view = renderInclude(store);
      if (flow === 'include') {
        fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
      } else {
        fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
        fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
      }
      await waitFor(() => expect(runAnalysisForChaptersSpy).toHaveBeenCalledTimes(1));
      openBookB(store, false);
      const before = bookView(store);
      const bRows = store.getState().chapters.chapters;
      view.rerender(
        <Provider store={store}>
          <HostedGenerationView
            chapters={bRows}
            characters={[hero]}
            paused
            title="Book B"
            bookId="b2"
            modelKey="coqui-xtts-v2"
            onRegenerate={() => {}}
            onRegenerateBook={() => {}}
            onRegenerateCharacterInChapter={() => {}}
            onPreview={() => {}}
          />
        </Provider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: /Cancel/i }));
      await flush();
      if (flow === 'include') expect(setChapterExcludedSpy).toHaveBeenLastCalledWith('b1', 3, true);
      expect(bookView(store)).toEqual(before);
    });

    it('control: a result that lands while the library is on screen still applies to the book the slices hold', async () => {
      const store = makeIncludeStore();
      store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 1, message: 'It failed before.' }));
      const { run, view } = await startReanalyse(store);
      view.unmount();
      store.dispatch(uiSlice.actions.goHome());
      await act(async () => run.resolve(subsetResponse));
      await flush();
      const s = store.getState();
      expect(s.cast.characters.map((c) => c.id)).toContain('wren');
      expect(s.chapters.analysisGapById?.[1]).toBeUndefined();
      expect(s.analysis.activeStream).toBeNull();
    });

    it('control: a result on the same book applies everything', async () => {
      const store = makeIncludeStore();
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
      store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 1, message: 'It failed before.' }));
      const { run, opts } = await startReanalyse(store);
      act(() => opts.onCastUpdate?.({ characters: [...characters, villain] }));
      expect(store.getState().cast.characters.map((c) => c.id)).toContain('a-villain');
      await act(async () => run.resolve(subsetResponse));
      await flush();
      const s = store.getState();
      expect(s.cast.characters.map((c) => c.id)).toContain('wren');
      expect(s.manuscript.sentences.some((x) => x.id === 51)).toBe(true);
      expect(s.chapters.analysisGapById?.[1]).toBeUndefined();
      expect(s.analysis.activeStream).toBeNull();
    });

    /* PR #3505 review pass 4 (P4a) — the stage names a new book at once; the
       slices move only when that book's read lands. Until then they still
       hold A, and the layout will not reload A on the way back, so the
       result must land in them. */
    it('a Re-analyse result after the stage moved to book B but before B\'s read landed applies to A', async () => {
      const store = makeIncludeStore();
      store.dispatch(chaptersSlice.actions.setAnalysisGap({ chapterId: 1, message: 'It failed before.' }));
      const { run, view } = await startReanalyse(store);
      view.unmount();
      store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'generating' }));
      await act(async () => run.resolve(subsetResponse));
      await flush();
      const s = store.getState();
      expect(s.manuscript.manuscriptId).toBe('m1');
      expect(s.cast.characters.map((c) => c.id)).toContain('wren');
      expect(s.manuscript.sentences.some((x) => x.id === 51)).toBe(true);
      expect(s.chapters.analysisGapById?.[1]).toBeUndefined();
    });

    /* #3519 — the reverse of P4a: the stage names A again while the pair still
       names B (B's read landed, A's re-read has not). The pair decides, so the
       result is skipped whatever the stage says. */
    it('a Re-analyse result with the stage back on A while the pair names B is skipped', async () => {
      const store = makeIncludeStore();
      const { run, view, opts } = await startReanalyse(store);
      view.unmount();
      openBookB(store, true);
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
      expect(store.getState().loadedBook).toEqual(
        loadedPair({ bookId: 'b2', manuscriptId: 'm2' }),
      );
      const before = bookView(store);
      act(() => opts.onCastUpdate?.({ characters: [villain] }));
      await act(async () => run.resolve(subsetResponse));
      await flush();
      expect(bookView(store)).toEqual(before);
    });
  });

  /* #3519 — redux-persist restores the manuscript slice's ids before any read,
     while the pair is still null: the view takes its manuscript from the pair,
     so it names none yet. */
  it('Re-analyse starts no run while only the restored manuscript slice names a manuscript', async () => {
    const hydrated = makeIncludeStore().getState();
    const store = makeIncludeStore({
      preloadedState: { ...hydrated, loadedBook: loadedPair({}) },
    });
    expect(store.getState().manuscript.manuscriptId).toBe('m1');
    renderInclude(store);
    fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
    fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(runAnalysisForChaptersSpy).not.toHaveBeenCalled();
    expect(store.getState().analysis.activeStream).toBeNull();
  });
});

/* Wave 3 — phone viewport contract for the Generation view: the page
   header action buttons (Pause / Resume / Regenerate) and each chapter
   row's collapsed grid both hit the ≥44px touch-target invariant from
   `docs/features/archive/81-mobile-tablet-support.md` while the responsive
   grid template at the top-level shrinks to single-column. Stat panel
   collapses 4-up → 2×2 below `sm:` so the four numbers don't compress
   to single digits at 375×667. */
describe('GenerationView — phone viewport (375×667, Wave 3)', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 667 });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: /max-width:\s*640px/.test(query) || /max-width:\s*767px/.test(query),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  it('header View queue button declares the ≥44px touch-target class (plan 102)', () => {
    /* Wave 4a moved Resume/Pause into the queue modal; the header slot
       now hosts the View queue CTA which must hit the same WCAG 2.5.5
       touch-target rule. */
    renderView();
    const viewQueue = screen.getByTestId('generation-view-queue');
    expect(viewQueue.className).toContain('min-h-[44px]');
  });

  it('stats panel uses 2-column grid on phone (collapses below sm:)', () => {
    renderView();
    /* "Completed" Stat lives inside the grid we just made responsive.
       Walk up to the grid container and assert the responsive class. */
    const completedLabel = screen.getByText(/Completed/i);
    const grid = completedLabel.closest('.grid');
    expect(grid).not.toBeNull();
    expect(grid!.className).toContain('grid-cols-2');
    expect(grid!.className).toContain('sm:grid-cols-4');
  });

  it('chapter row collapses to the mobile 5-column grid template', () => {
    renderView();
    /* The collapsed-row button is the chapter row's tap target. Its grid
       template carries the mobile-only 5-column shape (icon · CH · title ·
       badge · chevron) and the sm: 7-column override. */
    const ch1 = screen.getByText('Chapter 1');
    const row = ch1.closest('button');
    expect(row).not.toBeNull();
    expect(row!.className).toContain('grid-cols-[24px_44px_minmax(0,1fr)_auto_20px]');
    expect(row!.className).toContain('sm:grid-cols-[32px_52px');
    /* Touch-target invariant: the whole row is a tap target. */
    expect(row!.className).toContain('min-h-[44px]');
  });
});

describe('GenerationView — stuck-queued escape hatch + generated-time (side: stuck-queued)', () => {
  function makeViewStore(chapters: Chapter[]) {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        account: accountSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters(chapters));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters,
        sentences,
      } as any),
    );
    return store;
  }

  function renderWith(chapters: Chapter[]) {
    const store = makeViewStore(chapters);
    return render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={chapters}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('a queued row exposes "Generate this chapter" which enqueues just that chapter', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: () => Promise.resolve({ entries: [], paused: false }),
    } as Response);
    vi.stubGlobal('fetch', fetchMock);

    renderWith([chapter1, chapter2]);
    /* Expand the queued chapter — the escape-hatch action lives in the
       expanded panel (the collapsed row stays visually clean). */
    fireEvent.click(screen.getByText('Chapter 2'));
    const btn = screen.getByRole('button', { name: /Generate chapter 2/i });
    expect(btn).toBeInTheDocument();

    fireEvent.click(btn);
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/queue/enqueue',
      expect.objectContaining({ method: 'POST' }),
    );
    const call = fetchMock.mock.calls.find((c) => c[0] === '/api/queue/enqueue');
    const body = JSON.parse((call?.[1] as { body: string }).body) as {
      entries: { bookId: string; chapterId: number; scope: string }[];
    };
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({ bookId: 'b1', chapterId: 2, scope: 'this' });
    vi.unstubAllGlobals();
  });

  it('does NOT offer "Generate this chapter" on a done row', () => {
    renderWith([chapter1, chapter2]);
    fireEvent.click(screen.getByText('Chapter 1')); // done chapter
    expect(screen.queryByRole('button', { name: /Generate chapter 1/i })).toBeNull();
  });

  it('shows the audio-generated time on a done row with the absolute timestamp on hover', () => {
    const renderedAt = '2026-05-31T16:39:00.000Z';
    const done: Chapter = { ...chapter1, audioRenderedAt: renderedAt };
    renderWith([done, chapter2]);
    const label = screen.getByText(/^Generated /);
    expect(label).toBeInTheDocument();
    /* Tooltip carries the exact local date/time. */
    expect(label.getAttribute('title')).toBe(new Date(renderedAt).toLocaleString());
  });

  it('omits the generated-time line on a done row that predates audioRenderedAt', () => {
    /* chapter1 has no audioRenderedAt → no "Generated …" line (legacy audio). */
    renderWith([chapter1, chapter2]);
    expect(screen.queryByText(/^Generated /)).toBeNull();
  });
});

/* fe-17 — the explicit "Resume generation" button. Plan 137 made opening a
   book never auto-enqueue; this button is the deliberate one-click way to
   continue a book whose run was interrupted (queue drained server-side, some
   chapters still `queued`). It dispatches the same plan-137 pure-signal
   `requestStartGeneration` intent the "Approve cast & start generating" CTA
   uses, and is shown ONLY when there's queued work, nothing in flight, and
   no halting error. Pairs with docs/features/archive/137-reopen-never-auto-enqueues.md. */
describe('GenerationView — Resume generation button (fe-17)', () => {
  function makeResumeStore(chapters: Chapter[]) {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        account: accountSlice.reducer,
      },
    });
    store.dispatch(chaptersSlice.actions.setChapters(chapters));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters,
        sentences,
      } as any),
    );
    return store;
  }

  function renderResume(chapters: Chapter[]) {
    const store = makeResumeStore(chapters);
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={chapters}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    return store;
  }

  const inProgressChapter2: Chapter = { ...chapter2, state: 'in_progress' };

  it('initiates the start-generation flow when there is queued work and nothing in flight', () => {
    /* chapter1 done, chapter2 queued → queued > 0, inProgress = 0, no error.
       Spy on dispatch BEFORE render so the view's useDispatch captures the
       spy, not the original store method. The resume button now routes through
       the startGenerationFlow thunk (P3): a Qwen book opens the tier prompt, a
       non-Qwen book dispatches requestStartGeneration directly — both branches
       covered in start-generation-flow.test.ts. Here we only assert the button
       is wired to that flow. */
    const store = makeResumeStore([chapter1, chapter2]);
    const dispatchSpy = vi.spyOn(store, 'dispatch');
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[chapter1, chapter2]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    const btn = screen.getByTestId('generation-view-resume');
    expect(btn).toBeInTheDocument();

    fireEvent.click(btn);
    /* The thunk is dispatched as a function; whichever branch it takes, one of
       these is true. */
    const dispatched = dispatchSpy.mock.calls.map((c) => c[0]) as Array<
      ((...a: unknown[]) => unknown) | { type?: string }
    >;
    const initiatedFlow = dispatched.some(
      (a) =>
        typeof a === 'function' ||
        a?.type === uiSlice.actions.requestStartGeneration().type ||
        a?.type === uiSlice.actions.openStartGenPrompt().type,
    );
    expect(initiatedFlow).toBe(true);
  });

  it('is hidden while a chapter is in progress (a run is live)', () => {
    renderResume([chapter1, inProgressChapter2]);
    expect(screen.queryByTestId('generation-view-resume')).toBeNull();
  });

  it('is hidden when generation is halted on a stream-level error', () => {
    const store = makeResumeStore([chapter1, chapter2]);
    /* Stream-level failure (no chapterId) sets chapters.lastError → "halted". */
    store.dispatch(
      chaptersSlice.actions.applyGenerationTick({
        type: 'chapter_failed',
        chapterId: null,
        errorReason: 'Sidecar unreachable.',
      } as any),
    );
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[chapter1, chapter2]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    expect(screen.queryByTestId('generation-view-resume')).toBeNull();
  });

  it('is hidden when every chapter is done (no queued work)', () => {
    renderResume([chapter1, { ...chapter2, state: 'done', progress: 1 }]);
    expect(screen.queryByTestId('generation-view-resume')).toBeNull();
  });

  /* Bug 1 — a "Not queued" (held) chapter is queued under the hood but the user
     removed it from the queue. It must read "Not queued" (not "Queued"), and it
     must NOT count as queued work — so Resume stays hidden rather than offering
     to silently re-enqueue the chapter the user just deleted. */
  const heldChapter2: Chapter = { ...chapter2, held: true };

  it('renders a held chapter as "Not queued" rather than a "Queued" badge', () => {
    renderResume([chapter1, heldChapter2]);
    /* The held row shows the neutral "Not queued" pill. (A "Queued" summary
       stat still renders at the top — its value is now 0 because held chapters
       are excluded from the queued count — so we assert against the row's badge
       Pill specifically, not the stat label.) */
    const notQueued = screen.getByText('Not queued');
    expect(notQueued).toBeInTheDocument();
    const heldRow = notQueued.closest('.rounded-3xl');
    expect(heldRow).not.toBeNull();
    expect(within(heldRow as HTMLElement).queryByText('Queued')).toBeNull();
  });

  it('hides Resume generation when the only remaining work is held (not re-added)', () => {
    renderResume([chapter1, heldChapter2]);
    expect(screen.queryByTestId('generation-view-resume')).toBeNull();
  });
});

describe('GenerationView — srv-27 advisory QA badge', () => {
  function renderWithChapters(rows: Chapter[]) {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        account: accountSlice.reducer,
      },
    });
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('coqui-xtts-v2'));
    store.dispatch(chaptersSlice.actions.setChapters(rows));
    return render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={rows}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('renders a Suspect badge on a done chapter flagged suspect', () => {
    const suspect: Chapter = {
      ...chapter1,
      audioQa: {
        status: 'suspect',
        reasons: ['Suspiciously short — 10s rendered vs ~60s expected (possible truncation).'],
        measuredLufs: -16,
        truePeakDb: -1.5,
        durationSec: 10,
        expectedSec: 60,
        checkedAt: new Date().toISOString(),
      },
    };
    renderWithChapters([suspect]);
    const badge = screen.getByText('Suspect');
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveAttribute('title', expect.stringMatching(/short/i));
  });

  it('renders no Suspect badge when the QA verdict is ok', () => {
    const ok: Chapter = {
      ...chapter1,
      audioQa: {
        status: 'ok',
        reasons: [],
        measuredLufs: -16,
        truePeakDb: -1.5,
        durationSec: 62,
        expectedSec: 60,
        checkedAt: new Date().toISOString(),
      },
    };
    renderWithChapters([ok]);
    expect(screen.queryByText('Suspect')).toBeNull();
  });
});

describe('GenerationView — Wave 2 brand manifesto', () => {
  it('renders "Many voices, one machine." on the generation screen', () => {
    renderView();
    expect(screen.getByText('Many voices, one machine.')).toBeInTheDocument();
  });
});

describe('GenerationView — fe-29 More-help deep-link', () => {
  function renderWithFailedChapter(overrides: Partial<Chapter>) {
    const failedChapter: Chapter = {
      id: 1,
      title: 'Chapter 1',
      duration: '00:00',
      state: 'failed',
      progress: 0,
      characters: { narrator: 'failed', marlow: 'failed' },
      errorReason: 'Synthesis failed: VRAM exhausted.',
      ...overrides,
    };
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        account: accountSlice.reducer,
      },
    });
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('coqui-xtts-v2'));
    store.dispatch(chaptersSlice.actions.setChapters([failedChapter]));
    store.dispatch(
      manuscriptSlice.actions.hydrateFromAnalysis({
        bookId: 'b1',
        characters,
        chapters: [failedChapter],
        sentences,
      } as any),
    );
    return render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={[failedChapter]}
          characters={characters}
          paused
          title="the Coalfall Commission"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }

  it('failed chapter row links to #/help?code= when a FailureCode is present (fe-29)', () => {
    renderWithFailedChapter({
      generationRemediation: 'Reduce batch size or free VRAM.',
      generationErrorCode: 'vram-spill',
    });
    const link = screen.getByRole('link', { name: /more help/i });
    expect(link).toHaveAttribute('href', '#/help?code=vram-spill');
  });

  it('suppresses the More-help link for unknown codes', () => {
    renderWithFailedChapter({
      generationRemediation: 'An unrecognised error occurred.',
      generationErrorCode: 'unknown',
    });
    expect(screen.queryByRole('link', { name: /more help/i })).toBeNull();
  });
});

describe('ChapterSegmentStrip — issue waveform', () => {
  const baseAudio = {
    url: 's', durationSec: 20, sampleRate: 44100, peaks: Array(240).fill(0.5),
    segments: [
      { start: 0, end: 6, characterId: 'narrator', sentenceId: 1 },
      { start: 6, end: 10, characterId: 'narrator', sentenceId: 2, suspect: true, reasons: ['Long sentence'] },
    ],
  };

  it('shows the issue count + amber when a segment is flagged', async () => {
    vi.mocked(api.getChapterAudio).mockResolvedValue(baseAudio as never);
    render(<ChapterSegmentStrip chapter={{ id: 1, audioQa: { status: 'suspect', reasons: [] } } as never}
      bookId="b" characters={[]} />);
    expect(await screen.findByText(/1 issue to review/)).toBeInTheDocument();
  });

  it('summarises the flagged issues in a hover title on the count label', async () => {
    vi.mocked(api.getChapterAudio).mockResolvedValue(baseAudio as never);
    render(<ChapterSegmentStrip chapter={{ id: 1, audioQa: { status: 'suspect', reasons: [] } } as never}
      bookId="b" characters={[]} />);
    const label = await screen.findByText(/1 issue to review/);
    expect(label).toHaveAttribute('title', expect.stringContaining('Long sentence'));
  });

  it('shows the chapter-level baseline note when suspect but no per-segment issue', async () => {
    vi.mocked(api.getChapterAudio).mockResolvedValue({
      ...baseAudio,
      segments: [{ start: 0, end: 20, characterId: 'narrator', sentenceId: 1 }],
    } as never);
    render(<ChapterSegmentStrip chapter={{ id: 1, audioQa: { status: 'suspect', reasons: ['Near-silent'] } } as never}
      bookId="b" characters={[]} />);
    expect(await screen.findByText(/Chapter-level issue/)).toBeInTheDocument();
  });

  /* fs-10 (#412) — the chapter-title beat reaches this strip now that the
     server stops filtering it. It carries the narrator's characterId but no
     sentences, so it must NOT be painted in the narrator's palette colour. */
  it('paints the chapter-title beat neutrally, not in the narrator colour', async () => {
    vi.mocked(api.getChapterAudio).mockResolvedValue({
      ...baseAudio,
      segments: [
        { start: 1.5, end: 3.5, characterId: 'narrator', kind: 'title' },
        { start: 5, end: 20, characterId: 'narrator', sentenceId: 1 },
      ],
    } as never);
    render(<ChapterSegmentStrip chapter={{ id: 1 } as never} bookId="b" characters={[]} />);

    const band = await screen.findByTestId('segment-band-title');
    expect(band).toHaveAttribute('title', 'Chapter title · 0:01–0:03');
    expect(band).toHaveClass('bg-ink/25');
    expect(band.style.background).toBe('');
  });

  it('renders no title band for a legacy chapter without one', async () => {
    vi.mocked(api.getChapterAudio).mockResolvedValue({
      ...baseAudio,
      segments: [{ start: 0, end: 20, characterId: 'narrator', sentenceId: 1 }],
    } as never);
    render(<ChapterSegmentStrip chapter={{ id: 1 } as never} bookId="b" characters={[]} />);

    await screen.findByText('Narrative order');
    expect(screen.queryByTestId('segment-band-title')).toBeNull();
  });
});

describe('GenerationView — instruct selector is stable before hydrate (#3722)', () => {
  it('does not trip react-redux\'s "returned a different result" check when renderedInstructByChapter is absent', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { store } = renderView();
      expect(store.getState().chapters.renderedInstructByChapter).toBeUndefined();
      const unstable = warn.mock.calls.filter((c) => String(c[0]).includes('returned a different result'));
      expect(unstable).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('GenerationView — runtime so far ignores excluded chapters (#3919)', () => {
  /* The server heal now stamps `duration` on an excluded chapter that has
     audio on disk, and hydrate marks any chapter with audio `done`. The
     "Runtime so far" sum must still cover only the included chapters. */
  it('does not add the seconds of an excluded chapter that has audio on disk', () => {
    const store = configureStore({
      reducer: {
        analysis: analysisSlice.reducer,
        ui: uiSlice.reducer,
        chapters: chaptersSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        changeLog: changeLogSlice.reducer,
        cast: castSlice.reducer,
        library: librarySlice.reducer,
        queue: queueSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId: 'b1',
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-a', duration: '01:40' },
          { id: 2, title: 'Chapter 2', slug: '02-b', duration: '00:50', excluded: true },
        ],
        completedSlugs: ['01-a', '02-b'],
        characters,
      } as any),
    );
    const hydrated = store.getState().chapters.chapters;
    expect(hydrated.map((c) => c.state)).toEqual(['done', 'done']);
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={hydrated}
          characters={characters}
          paused
          title="Runtime Fixture"
          bookId="b1"
          modelKey="kokoro-v1"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
    const label = screen.getByText(/Runtime so far:/);
    expect(label.textContent).toContain('1:40');
    expect(label.textContent).not.toContain('2:30');
  });
});

describe('GenerationView — skipped no-text chapter (#3507)', () => {
  const RENDERED_PAST = '2020-01-01T00:00:00Z';
  const suspect = { status: 'suspect', reasons: ['Near silent.'] };

  /* Chapters 1 and 3 have audio; chapter 2 has no narratable text, so the real
     hydrate marks it done and skipped. Chapter 1 carries a post-render
     reassignment and chapter 3 an old engine plus a suspect verdict, so each
     caption is shown to render somewhere. Chapter 2 gets the same inputs. */
  function renderBookWithSkippedChapter() {
    const store = makeStore();
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId: 'b1',
        chapters: [
          {
            id: 1,
            title: 'Chapter 1',
            slug: '01-a',
            duration: '00:49',
            audioModelKey: 'coqui-xtts-v2',
            audioRenderedAt: RENDERED_PAST,
          },
          {
            id: 2,
            title: 'Chapter 2',
            slug: '02-b',
            audioModelKey: 'kokoro-v1',
            audioRenderedAt: RENDERED_PAST,
            audioQa: suspect,
          },
          {
            id: 3,
            title: 'Chapter 3',
            slug: '03-c',
            duration: '00:42',
            audioModelKey: 'kokoro-v1',
            audioRenderedAt: RENDERED_PAST,
            audioQa: suspect,
          },
        ],
        completedSlugs: ['01-a', '03-c'],
        characters,
        analysis: { noTextChapterIds: [2] },
      } as any),
    );
    for (const chapterId of [1, 2]) {
      store.dispatch(changeLogSlice.actions.bumpBoundaryMove({ chapterId, count: 1 }));
    }
    const hydrated = store.getState().chapters.chapters;
    render(
      <Provider store={store}>
        <HostedGenerationView
          chapters={hydrated}
          characters={characters}
          paused={false}
          title="No Text Fixture"
          bookId="b1"
          modelKey="coqui-xtts-v2"
          onRegenerate={() => {}}
          onRegenerateBook={() => {}}
          onRegenerateCharacterInChapter={() => {}}
          onPreview={() => {}}
        />
      </Provider>,
    );
  }
  const row = (id: number) => within(document.getElementById(`chapter-${id}`)!);

  it('counts the skipped chapter as complete in the header and shows the all-complete state', () => {
    renderBookWithSkippedChapter();
    expect(screen.getByText(/3 of 3 chapters complete/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Regenerate$/ })).toBeInTheDocument();
    expect(screen.queryByTestId('generation-view-resume')).not.toBeInTheDocument();
  });

  it('says why the skipped row has no audio and offers only Exclude, Rename and Re-analyse', () => {
    renderBookWithSkippedChapter();
    expect(row(2).getByText('Done')).toBeInTheDocument();
    expect(row(2).getByTestId('chapter-row-2-no-text')).toHaveTextContent(
      'No text to narrate. Skipped and counted as complete.',
    );
    expect(row(2).queryByText(/^Generated /)).not.toBeInTheDocument();
    expect(row(2).queryByRole('button', { name: /Preview/ })).not.toBeInTheDocument();
    expect(row(2).queryByRole('button', { name: 'Regenerate this chapter' })).not.toBeInTheDocument();
    expect(row(2).getByRole('button', { name: /^Exclude$/ })).toBeEnabled();
    expect(row(2).getByRole('button', { name: 'Rename chapter 2' })).toBeEnabled();
    expect(row(2).getByTestId('chapter-row-2-reanalyse')).toBeEnabled();
  });

  it('keeps Preview and Regenerate on a done chapter with audio', () => {
    renderBookWithSkippedChapter();
    for (const id of [1, 3]) {
      expect(row(id).getByRole('button', { name: /Preview/ })).toBeInTheDocument();
      expect(row(id).getByRole('button', { name: 'Regenerate this chapter' })).toBeInTheDocument();
      expect(row(id).getByText(/^Generated /)).toBeInTheDocument();
      expect(row(id).queryByTestId(`chapter-row-${id}-no-text`)).not.toBeInTheDocument();
    }
  });

  it('(f) expands the skipped row with no per-character Regenerate and no audio fetch', () => {
    renderBookWithSkippedChapter();
    fireEvent.click(row(2).getByText('Chapter 2'));
    /* The expanded body is mounted: the cast is still listed. */
    expect(row(2).getByText('Marlow')).toBeInTheDocument();
    expect(
      row(2).queryByRole('button', { name: /Regenerate .+ in this chapter/ }),
    ).not.toBeInTheDocument();
    expect(api.getChapterAudio).not.toHaveBeenCalled();
    expect(row(2).getByRole('button', { name: /^Exclude$/ })).toBeEnabled();
    expect(row(2).getByRole('button', { name: 'Rename chapter 2' })).toBeEnabled();
    expect(row(2).getByTestId('chapter-row-2-reanalyse')).toBeEnabled();

    /* A done chapter with audio keeps both. */
    fireEvent.click(row(1).getByText('Chapter 1'));
    expect(
      row(1).getByRole('button', { name: 'Regenerate Marlow in this chapter' }),
    ).toBeInTheDocument();
    expect(api.getChapterAudio).toHaveBeenCalledWith(expect.objectContaining({ chapterId: 1 }));
  });

  it('shows no stale, engine-drift or Suspect caption on the skipped row', () => {
    renderBookWithSkippedChapter();
    expect(row(1).getByText(/Sentences reassigned/)).toBeInTheDocument();
    expect(row(3).getByText(/current engine is/)).toBeInTheDocument();
    expect(row(3).getByText('Suspect')).toBeInTheDocument();
    expect(row(2).queryByText(/Sentences reassigned/)).not.toBeInTheDocument();
    expect(row(2).queryByText(/current engine is/)).not.toBeInTheDocument();
    expect(row(2).queryByText('Suspect')).not.toBeInTheDocument();
  });
});
