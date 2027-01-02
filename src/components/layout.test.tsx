/* Pairs with docs/features/archive/27-book-state-persistence.md.

   Pins the per-book hydration effect's revisions branch: when the user
   lands on a book stage and `getBookState` resolves with a `revisions`
   payload, Layout dispatches `revisionsActions.hydrate`
   BEFORE the 30s `pollRevisions` interval starts. This is the cold-load
   path that closes the brief empty-state flash window that used to
   render between mount and the first poll tick.

   This test deliberately drives the layout's mount sequence through to
   the dispatch and then unmounts — it does NOT exercise the 30s poll
   itself, the analysing pill rehydration, or any of the other side-
   effects the layout runs alongside. Those have their own paired tests. */

import { BookInUseError } from '../lib/book-read';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, within, cleanup } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore, type Middleware, type UnknownAction } from '@reduxjs/toolkit';
import { MemoryRouter, Routes, Route, useOutletContext } from 'react-router';
import { useEffect } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { uiSlice } from '../store/ui-slice';
import { castSlice } from '../store/cast-slice';
import { chaptersSlice } from '../store/chapters-slice';
import { revisionsSlice } from '../store/revisions-slice';
import { manuscriptSlice, manuscriptActions } from '../store/manuscript-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { librarySlice } from '../store/library-slice';
import { voicesSlice } from '../store/voices-slice';
import { changeLogSlice, changeLogActions } from '../store/change-log-slice';
import { accountSlice } from '../store/account-slice';
import { bookMetaSlice } from '../store/book-meta-slice';
import { exportsSlice } from '../store/exports-slice';
import { analysisSlice } from '../store/analysis-slice';
import { castDesignSlice } from '../store/cast-design-slice';
import { queueSlice } from '../store/queue-slice';
import { tourSlice } from '../store/tour-slice';
import { listenProgressSlice } from '../store/listen-progress-slice';
import { settingsSlice, DEFAULT_AUTOSAVE_DEBOUNCE_MS } from '../store/settings-slice';
import { continueListeningSlice } from '../store/continue-listening-slice';
import {
  persistenceMiddleware,
  flushBookPersistence,
  dropRetainedSaves,
  FLUSH_RETRY_DELAYS_MS,
} from '../store/persistence-middleware';
import { bookBusySlice } from '../store/book-busy-slice';
import { castGateMiddleware } from '../store/cast-gate';
import { notificationsSlice } from '../store/notifications-slice';
import { prosodySlice } from '../store/prosody-slice';
import { scriptReviewSlice } from '../store/script-review-slice';
import { configSlice } from '../store/config-slice';
import { ttsDeviceKeyFor } from '../lib/analyzer-endpoints';
import { spliceSlice } from '../store/splice-slice';
import { voiceLibrarySlice } from '../store/voice-library-slice';

const getBookStateMock = vi.fn();
const pollRevisionsMock = vi.fn();
const pollRevisionsBulkMock = vi.fn();
const putBookStateMock = vi.fn();
const restoreBookBackupMock = vi.fn();
const deleteBookMock = vi.fn();
/* Task 22 — the A/B player's per-op routes. */
const acceptRevisionMock = vi.fn();
const rejectRevisionMock = vi.fn();
const restorePreviousUnrecordedMock = vi.fn();
const getChapterAudioPreviousMock = vi.fn();
const matchVoicesMock = vi.fn();
const getAnalyzerModelsMock = vi.fn();
const getAnalysisStateMock = vi.fn();
const mergeCharactersMock = vi.fn();
const unlinkAliasMock = vi.fn();
const repointAliasMock = vi.fn();
const getBookBusyMock = vi.fn(async (..._a: unknown[]): Promise<string[]> => []);
const linkPriorMock = vi.fn();
const deleteVoiceLibraryMock = vi.fn();

vi.mock('../lib/api', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/api')>();
  return {
    ...mod,
    api: {
      /* Library + voice library + base-voice catalogue hydrate on mount —
         resolve to empty so they no-op without throwing. */
      getLibrary: vi.fn(async () => ({ authors: [] })),
      getVoices: vi.fn(async () => ({ voices: [], dropped: [] })),
      getBaseVoices: vi.fn(async () => ({ voices: [] })),
      setVoicePin: vi.fn(async () => {}),
      /* Account fetch (createAsyncThunk wraps this) — resolve to minimal
         UserSettings so the slice's hydrate doesn't reject. */
      getUserSettings: vi.fn(async () => ({})),
      /* The line this test is actually about. Configured per-test via
         getBookStateMock.mockResolvedValue. */
      getBookState: (...args: unknown[]) => getBookStateMock(...args),
      /* Persistence-middleware's PUT sink — only wired into the store by the
         tests below that use `makeStoreWithScopeAndPersistence()` (the #3435
         cast-persist-vs-book-switch tests); a stub here so it's never
         `undefined` if the middleware is ever wired into a test that doesn't
         configure it. */
      putBookState: (...args: unknown[]) => putBookStateMock(...args),
      /* Account -> Restore from backup (the #3784 D7 restore case). */
      listBookBackups: async () => [
        { file: '20260101-000000.json', sizeBytes: 1024, createdAt: '2026-01-01T00:00:00.000Z' },
      ],
      restoreBookBackup: (...args: unknown[]) => restoreBookBackupMock(...args),
      /* Library -> Delete (the #3784 pass-12 delete cases). */
      deleteBook: (bookId: unknown) => deleteBookMock(bookId),
      /* Cold-boot analysis state probe — return null so the analysing-pill
         rehydration short-circuits. */
      getAnalysisState: (...args: unknown[]) => getAnalysisStateMock(...args),
      /* Workspace-wide cold-boot scan. Layout's mount
         effect calls this; return empty so no pill seeds. */
      getActiveAnalyses: vi.fn(async () => ({ snapshots: [] })),
      /* The 30 s pollRevisions interval. Resolve to empty so it doesn't
         overwrite the slice between hydrate and the test's assertions. */
      pollRevisions: (...args: unknown[]) => pollRevisionsMock(...args),
      /* Background bulk-poll fan-out across all known books — the
         #3376 test resolves this per-test; default to empty so the
         per-render fetch doesn't crash the test harness. */
      pollRevisionsBulk: (...args: unknown[]) => pollRevisionsBulkMock(...args),
      /* useTtsLifecycle polls /health on mount; resolve to unreachable so
         no pending pill state lands. */
      getSidecarHealth: vi.fn(async () => ({ status: 'unreachable', url: '(test)' })),
      /* useTtsLifecycle also polls /api/gpu/queue on the same cadence (the
         GPU semaphore depth that drives the "GPU busy · N waiting ·" pill
         prefix). Stub to an empty queue so the pill renders without the
         prefix in these tests. */
      getGpuQueueState: vi.fn(async () => ({ queueDepth: 0, devices: [] })),
      /* useTtsLifecycle also polls the code-43 auto-revert trip status on the
         same cadence (task 16/16.5, #2974) — resolve to null so no trip
         banner state lands, same pattern as getGpuQueueState above. */
      getGpuTripStatus: vi.fn(async () => null),
      /* Task 10 (#1839) — the resident-model Stop control in the global TTS
         notice banner calls ttsLifecycle.kokoro/coqui.onStop(), which hits
         these. Not exercised by most tests in this file, but useTtsLifecycle
         needs both defined on the mocked api module or a real Stop click
         throws "api.unloadSidecar is not a function". */
      loadSidecar: vi.fn(async () => ({ status: 'ready' })),
      unloadSidecar: vi.fn(async () => ({ status: 'idle' })),
      /* Voice matching fires on the confirm stage only; we render at
         'ready' here so it shouldn't trigger, but keep a stub so any
         drift in that guard doesn't crash the test. */
      matchVoices: (...args: unknown[]) => matchVoicesMock(...args),
      /* Plan 90 — Layout fetches the series roster on bookId change so
         the manuscript-view reassign picker has roster entries to surface.
         Return empty so the effect's catch path doesn't fire and these
         tests stay focused on per-book hydration. */
      getSeriesRoster: vi.fn(async () => ({ characters: [] })),
      /* fs-21 — boot-splash readiness gate fetches this once on mount; resolve
         ready so the splash clears and the normal app renders. A vi.fn() (not
         a plain arrow) so individual tests can override the resolved value
         per-test (see the Retry-suppression describe block below), same
         pattern as getSidecarHealth/setShelfStatus elsewhere in this file. */
      getSetupReadiness: vi.fn(async () => ({
        ready: true,
        completedAt: '2026-06-12T00:00:00.000Z',
        blockers: {
          sidecar: { status: 'pass', cause: 'pass', message: '', remediation: '' },
          ffmpeg: { status: 'pass', cause: 'pass', message: '', remediation: '' },
          tts: { status: 'pass', cause: 'pass', message: '', remediation: '' },
          analyzer: { status: 'pass', cause: 'pass', message: '', remediation: '' },
        },
        info: { gpu: 'cuda · 1.2 / 8.0 GB reserved' },
      })),
      /* Guided-tour boot fetch — resolve to not-completed so the tour slice
         stays inactive (overlay renders null) and the test harness is unaffected. */
      getTourStatus: vi.fn(async () => ({ completedAt: null })),
      getConfig: vi.fn(async () => ({ groups: [], descriptors: [], values: {}, restartPending: false, cudaEnvShadow: false, envCleanupCandidates: [] })),
      /* MiniPlayer stubs — needed when Layout renders a MiniPlayer (ready stage
         with a current track). Defaults to no-ops so the player mounts cleanly. */
      getChapterAudio: vi.fn(async () => ({
        url: '/api/books/b1/chapters/1/audio.mp3',
        durationSec: 600,
        peaks: [],
        sampleRate: 44100,
        segments: [],
      })),
      /* Task 22 — the A/B player's per-op routes, configured per-test via
         the matching Mock above. */
      acceptRevision: (...a: unknown[]) => acceptRevisionMock(...a),
      rejectRevision: (...a: unknown[]) => rejectRevisionMock(...a),
      restorePreviousUnrecorded: (...a: unknown[]) => restorePreviousUnrecordedMock(...a),
      getChapterAudioPrevious: (...a: unknown[]) => getChapterAudioPreviousMock(...a),
      getListenProgress: vi.fn(async () => null),
      putListenProgress: vi.fn(async () => ({
        chapterId: 1,
        currentSec: 0,
        updatedAt: new Date().toISOString(),
      })),
      putListenStats: vi.fn(async () => ({})),
      /* fs-15 shelf-status — the auto-finish call. Mocked as a vi.fn so tests
         can assert it was called with {finished:true}. */
      setShelfStatus: vi.fn(async () => ({
        chapterId: 1,
        currentSec: 0,
        updatedAt: new Date().toISOString(),
      })),
      /* fe-47 tier-modal test — the "apply tier to cast" sink. */
      setCastTier: vi.fn(async () => ({ updated: 0 })),
      /* #3570 — Layout loads the analyzer catalog at boot so endpoint labels resolve. */
      getAnalyzerModels: (...args: unknown[]) => getAnalyzerModelsMock(...args),
      /* Plan 291 — the profile drawer's merge, and the busy check a failed
         merge's re-read waits on. */
      mergeCharacters: (...args: unknown[]) => mergeCharactersMock(...args),
      unlinkAlias: (...args: unknown[]) => unlinkAliasMock(...args),
      repointAlias: (...args: unknown[]) => repointAliasMock(...args),
      getBookBusy: (...args: unknown[]) => getBookBusyMock(...args),
      /* The drawer's manual prior-book link (review pass 3, H). */
      linkPriorCharacter: (...args: unknown[]) => linkPriorMock(...args),
      /* Delete on a My voices card (#6857). */
      deleteVoiceLibrary: (...args: unknown[]) => deleteVoiceLibraryMock(...args),
    },
    AnalysisError: class extends Error {},
    ExportIncompleteError: class extends Error {
      missing: string[] = [];
    },
  };
});

/* Stub the route-prefetch thunks. Layout fires importUploadView() /
   importGenerationView() from stage-keyed effects to warm lazy chunks; those
   real dynamic imports resolve AFTER a test finishes, and Vitest 4 now fails
   the run on the resulting post-teardown EnvironmentTeardownError (Vitest 2
   swallowed it). Prefetch is a pure perf optimisation, never under test here,
   so no-op it to keep the imports from outliving the jsdom environment. */
vi.mock('../routes/prefetch', () => ({
  importGenerationView: vi.fn(() => Promise.resolve({})),
  importUploadView: vi.fn(() => Promise.resolve({})),
}));

/* Plan 289 — the N5 / Library-Edit cases drive BooksRoute's real `onEditBook`
   inside Layout. The library view itself is not under test: a stub exposes
   one button that calls `onEditBook` with the book and patch the test sets. */
const libraryEdit = vi.hoisted(() => ({
  current: null as null | { book: { bookId: string; title: string }; patch: Record<string, unknown> },
}));
vi.mock('../views/book-library', () => ({
  BookLibraryView: (p: {
    onEditBook: (b: unknown, patch: unknown) => Promise<void>;
    onDeleteBook: (b: unknown) => Promise<void>;
  }) => (
    <>
      <button
        type="button"
        data-testid="library-edit"
        onClick={() => void p.onEditBook(libraryEdit.current!.book, libraryEdit.current!.patch)}
      >
        Edit
      </button>
      {/* #3784 pass 12 — the delete cases drive the real `onDeleteBook`. */}
      <button
        type="button"
        data-testid="library-delete"
        onClick={() => void p.onDeleteBook(libraryEdit.current!.book)}
      >
        Delete
      </button>
    </>
  ),
}));

/* The Account view is mounted for the restore case; its update card is not under test. */
vi.mock('../components/upgrade-card', () => ({ UpgradeCard: () => null }));
vi.mock('./duplicate-book-repair-banner', () => ({
  DuplicateBookRepairBanner: () => <div data-testid="duplicate-book-repair-banner-mount" />,
}));
vi.mock('./kokoro-cpu-banner', () => ({
  KokoroCpuBanner: () => <div data-testid="kokoro-cpu-banner-mount" />,
}));
vi.mock('./repair-reload-blocked', () => ({
  RepairReloadBlocked: () => <div data-testid="repair-reload-blocked-mount" />,
}));

/* The drawer is stood in for by one button so a test can drive Layout's own
   onSave (the profile-save stale-audio nudge) without the drawer's form. The
   stand-in is opt-in (`profileDrawerStub.on`, set by that describe only): every
   other test renders the real drawer. */
const profileDrawerStub = vi.hoisted(() => ({ on: false }));
vi.mock('../modals/profile-drawer', async () => {
  const actual = await vi.importActual<typeof import('../modals/profile-drawer')>('../modals/profile-drawer');
  return {
    ...actual,
    ProfileDrawer: (p: Parameters<typeof actual.ProfileDrawer>[0]) =>
      profileDrawerStub.on ? (
        <>
          <button
            data-testid="mock-profile-save"
            onClick={() => p.onSave({ ...p.character, voiceId: 'changed-voice' }, { hadConflict: false })}
          />
          <button
            data-testid="mock-profile-merge"
            onClick={() => void p.onMerge?.(p.character.id, 'other').catch(() => {})}
          />
          <button data-testid="mock-profile-link-prior" onClick={() => void p.onLinkPrior?.('eliza', 'B', 'eliza')} />
          <button
            data-testid="mock-profile-unlink"
            onClick={() => void p.onUnlinkAlias?.(p.character.id, 'Liza', { mode: 'split' }).catch(() => {})}
          />
          <button
            data-testid="mock-profile-repoint"
            onClick={() =>
              void p.onUnlinkAlias?.(p.character.id, 'Liza', { mode: 'move', targetCharacterId: 'other' })
            }
          />
          <button data-testid="mock-profile-reassign" onClick={() => p.onReassignLines?.(p.character.id)} />
          <button data-testid="mock-profile-review-duplicate" onClick={() => p.onReviewDuplicate?.()} />
        </>
      ) : (
        <actual.ProfileDrawer {...p} />
      ),
  };
});

vi.mock('../store/prosody-thunk', () => ({
  runProsodyPasses: vi.fn(() => Promise.resolve({ totalAnnotations: 0, totalChapters: 0, failed: 0, skipped: 0 })),
}));

import { Layout, _resetRevisionsErrorToastedForTests, _resetRevisionPollWarningsForTests, type LayoutContext } from './layout';
import { ConfirmRoute } from '../routes';
import { api, ApiError } from '../lib/api';
import { setVoicePinned } from '../store/voices-thunks';
import { uiActions } from '../store/ui-slice';
import { repairFetch, __resetRepairEpochForTest } from '../lib/repair-epoch';
import { revisionsActions } from '../store/revisions-slice';
import { revisionPlayerMiddleware } from '../store/revision-player-middleware';
import { castActions } from '../store/cast-slice';
import { analysisActions } from '../store/analysis-slice';
import { RevisionOpFailure } from '../lib/revision-op-failure';
import { bookMetaActions, selectEffectiveMeta } from '../store/book-meta-slice';
import { exportsActions } from '../store/exports-slice';
import { notificationsActions } from '../store/notifications-slice';
import type { BookExportJob, DriftEvent, LibraryBook, LibraryResponse } from '../lib/types';
import { STALL_THRESHOLD_MS } from '../store/chapters-slice';
import type { Chapter, Character, Voice } from '../lib/types';
import {
  selectUndesignedQwenCharacters,
  selectVoiceReadinessGateShouldFire,
} from '../store/voice-readiness-selectors';
import type { RootState } from '../store';
import { modelLabel } from '../lib/model-label';
import type { AnalyzerCatalog } from '../lib/types';
import { StaleAudioBanner } from './stale-audio-banner';
import { deleteLibraryVoiceFlow } from '../store/delete-library-voice-flow';
import { BooksRoute } from '../routes/index';
import { AccountView } from '../views/account';
import { createBookStateDisk } from '../test/book-state-disk';

/* #3519 — the identity records a test preloads to make them differ, which no
   action can: a page reload restores the manuscript slice's identity fields and
   leaves the loaded-book pair empty. */
type ReloadedState = {
  manuscript: ReturnType<typeof manuscriptSlice.reducer>;
  loadedBook?: ReturnType<typeof loadedBookSlice.reducer>;
};
/* The two identity reducers, starting at `start` when a test gives one. */
const identityReducers = (start?: ReloadedState) => ({
  manuscript: (state = start?.manuscript, action: UnknownAction) =>
    manuscriptSlice.reducer(state, action),
  loadedBook: (state = start?.loadedBook, action: UnknownAction) =>
    loadedBookSlice.reducer(state, action),
});
const restoredManuscript = (bookId: string) => ({
  ...manuscriptSlice.getInitialState(),
  bookId,
  manuscriptId: `mns_${bookId}`,
  title: `Book ${bookId}`,
});

/* #5987 — every store built with `persistenceMiddleware`, and the books its
   stage named. Its saves sit on debounce and retry timers, and every PUT goes
   through the one shared `putBookStateMock`: a save still armed when its test
   ends fires inside the NEXT test, against that test's mock and its call
   counts (under CPU load the #3421 repro's pending save added a second 4-PUT
   chain to the exhausted test's count). The top-level afterEach below drains
   them all before the next test starts. */
const persistenceStores: { store: { dispatch: (action: unknown) => unknown }; books: Set<string> }[] = [];
const stagedBooks =
  (books: Set<string>): Middleware =>
  (api) =>
  (next) =>
  (action) => {
    const result = next(action);
    const id = ((api.getState() as { ui: { stage: { bookId?: string } } }).ui.stage).bookId;
    if (id) books.add(id);
    return result;
  };
function tracked<S extends { dispatch: (action: never) => unknown }>(books: Set<string> | null, store: S): S {
  if (books) persistenceStores.push({ store: store as never, books });
  return store;
}
/* Unmount Layout (it queues nothing more), let the server answer, run the
   stores' timers out (fake ones by advancing, while they are still
   installed), then send and await whatever is left. A flight parked on a PUT
   that never settles (the #3426 stall model's deferred, `repairFetch`'s held
   request once a reload is decided in the #3713 block) can never send again:
   it is waited on for at most DRAIN_BOUND_MS, just over the longest retry gap
   a live flight on real timers can still be in, then left. Fake timers are
   advanced past a whole chain: the save debounce (the settings slice's
   default, which every store here keeps) plus every retry gap. */
const DRAIN_MARGIN_MS = 500;
const DRAIN_BOUND_MS = Math.max(...FLUSH_RETRY_DELAYS_MS) + DRAIN_MARGIN_MS;
const DRAIN_FAKE_ADVANCE_MS =
  DEFAULT_AUTOSAVE_DEBOUNCE_MS + FLUSH_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) + DRAIN_MARGIN_MS;
async function drainPersistenceStores() {
  const stores = persistenceStores.splice(0);
  if (stores.length === 0) {
    vi.useRealTimers();
    return;
  }
  cleanup();
  putBookStateMock.mockResolvedValue(undefined);
  if (vi.isFakeTimers()) await act(async () => { await vi.advanceTimersByTimeAsync(DRAIN_FAKE_ADVANCE_MS); });
  vi.useRealTimers();
  for (const { store, books } of stores) {
    const waits = Array.from(books, (id) => store.dispatch(flushBookPersistence(id)) as Promise<unknown> | null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, DRAIN_BOUND_MS); });
    await act(async () => { await Promise.race([Promise.all(waits), bound]); });
    clearTimeout(timer);
  }
}

function makeStore(extraMiddleware: Middleware[] = [], preloadedState?: ReloadedState) {
  const books = extraMiddleware.includes(persistenceMiddleware) ? new Set<string>() : null;
  return tracked(books, configureStore({
    middleware: (getDefault) => getDefault().concat(...extraMiddleware, ...(books ? [stagedBooks(books)] : [])),
    reducer: {
      ui: uiSlice.reducer,
      account: accountSlice.reducer,
      cast: castSlice.reducer,
      chapters: chaptersSlice.reducer,
      revisions: revisionsSlice.reducer,
      ...identityReducers(preloadedState),
      library: librarySlice.reducer,
      voices: voicesSlice.reducer,
      changeLog: changeLogSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      exports: exportsSlice.reducer,
      analysis: analysisSlice.reducer,
      castDesign: castDesignSlice.reducer,
      queue: queueSlice.reducer,
      tour: tourSlice.reducer,
      listenProgress: listenProgressSlice.reducer,
      settings: settingsSlice.reducer,
      continueListening: continueListeningSlice.reducer,
      notifications: notificationsSlice.reducer,
      prosody: prosodySlice.reducer,
      scriptReview: scriptReviewSlice.reducer,
      config: configSlice.reducer,
      splice: spliceSlice.reducer,
      /* The clone-readiness gate reads the voice library. */
      voiceLibrary: voiceLibrarySlice.reducer,
      /* Plan 291 — the cast gate's busy cache. */
      bookBusy: bookBusySlice.reducer,
    },
  }));
}

/* Plan 286, Task 18 — helpers for the server-owned revisions hydrate tests. */
const F1 = '000000000000001-a';
function bookStateFor(bookId: string, revisions: unknown, extra: Record<string, unknown> = {}) {
  return {
    state: { bookId, manuscriptId: `mns_${bookId}`, title: `Book ${bookId}`, author: 'Della Renwick', series: 'Standalones',
      seriesPosition: null, isStandalone: true, manuscriptFile: 'manuscript.txt', castConfirmed: true, chapters: [],
      coverGradient: ['#3C194F', '#0F0E0D'], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    cast: { characters: [{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' }] },
    manuscript: { wordCount: 0, format: 'plaintext' }, manuscriptEdits: null,
    revisions, completedSlugs: [], chapterCharacters: {}, changeLog: null, ...extra,
  };
}
const revState = (bookId: string, fileId: string | null, rev: number, ids: string[]) =>
  ({ bookId, fileId, rev, pending: ids.map((id) => ({ id, chapterId: 3, characterId: 'eliza', segments: [] })), dismissed: [], acceptedSelections: {}, timeline: {} });
/* A catch-all route, not `/books/:bookId/cast` — several of these tests call
   uiActions.goHome() and reopen. Layout's own stage->URL sync effect
   (skipFirst) navigates for real on the first stage change after mount, and
   a route scoped to just the book path would then fail to match '/' and
   unmount Layout, exactly as the #3395 pass 3 R1/R1b/R2 tests this task
   replaces already found and worked around (see git history). */
function renderLayoutAt(store: ReturnType<typeof makeStore>, bookId: string) {
  return render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[`/books/${bookId}/cast`]}>
        <Routes><Route path="*" element={<Layout />} /></Routes>
      </MemoryRouter>
    </Provider>,
  );
}
const openAt = (store: ReturnType<typeof makeStore>, id: string) =>
  act(() => { store.dispatch({ type: 'ui/openBook', payload: { id, status: 'cast_pending' } }); });

/** Same shape as `makeStore()`, plus `persistenceMiddleware` — the
    production store's real debounced PUT-on-mutation behaviour. Needed by
    the #3435 tests below, which assert on the `cast` patches
    `api.putBookState` receives while a book switch is in flight. Kept separate from the plain `makeStore()` so the many tests that
    don't care about persistence aren't dragged through the debounce timers. */
function makeStoreWithScopeAndPersistence(preloadedState?: ReloadedState) {
  const books = new Set<string>();
  return tracked(books, configureStore({
    reducer: {
      ui: uiSlice.reducer,
      account: accountSlice.reducer,
      cast: castSlice.reducer,
      chapters: chaptersSlice.reducer,
      revisions: revisionsSlice.reducer,
      ...identityReducers(preloadedState),
      library: librarySlice.reducer,
      voices: voicesSlice.reducer,
      changeLog: changeLogSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      exports: exportsSlice.reducer,
      analysis: analysisSlice.reducer,
      castDesign: castDesignSlice.reducer,
      queue: queueSlice.reducer,
      tour: tourSlice.reducer,
      listenProgress: listenProgressSlice.reducer,
      settings: settingsSlice.reducer,
      continueListening: continueListeningSlice.reducer,
      notifications: notificationsSlice.reducer,
      prosody: prosodySlice.reducer,
      scriptReview: scriptReviewSlice.reducer,
    },
    middleware: (getDefault) => getDefault().concat(persistenceMiddleware, stagedBooks(books)),
  }));
}

beforeEach(() => {
  getAnalysisStateMock.mockReset();
  getAnalysisStateMock.mockResolvedValue(null);
  getBookStateMock.mockReset();
  pollRevisionsMock.mockReset();
  pollRevisionsMock.mockResolvedValue({ pending: [], drift: [] });
  pollRevisionsBulkMock.mockReset();
  pollRevisionsBulkMock.mockResolvedValue({ byBookId: {} });
  putBookStateMock.mockReset();
  putBookStateMock.mockResolvedValue(undefined);
  restoreBookBackupMock.mockReset();
  deleteBookMock.mockReset();
  deleteBookMock.mockResolvedValue(undefined);
  acceptRevisionMock.mockReset();
  rejectRevisionMock.mockReset();
  restorePreviousUnrecordedMock.mockReset();
  getChapterAudioPreviousMock.mockReset();
  matchVoicesMock.mockReset();
  matchVoicesMock.mockResolvedValue({ matches: [] });
});
afterEach(drainPersistenceStores);

describe('Layout — per-book hydration: revisions branch (plan 27)', () => {
  it('re-fetches getBookState when entering /confirm with manuscript hydrated but cast empty', async () => {
    /* Regression for the confirm-cast-empty race (fix branch
       fix/frontend-confirm-cast-empty-race). When analyseManuscript's
       'result' SSE event lands with characters absent (or a Phase 0 cache
       resume skipped the streamed mergeCharacters path), manuscriptActions
       .hydrateFromAnalysis still populates manuscript.{bookId,manuscriptId,
       title} while castActions.hydrateFromAnalysis no-ops (its guard:
       `if (characters?.length)`). The user lands on /confirm with cast=[]
       and the view renders "0 speaking characters detected." Layout's
       per-book hydration effect now requires cast.characters.length > 0
       on the confirm/ready stages before short-circuiting; the previous
       check (manuscript-only) skipped the disk refetch and left cast
       empty. This test pins that contract by pre-populating the manuscript
       slice (simulating hydrateFromAnalysis having run) and verifying
       Layout still calls getBookState. */
    getBookStateMock.mockResolvedValue({
      state: {
        bookId: 'b1',
        manuscriptId: 'mns_test',
        title: 'The Floodmark',
        author: 'Della Renwick',
        series: 'The Hollow Tide',
        seriesPosition: 8.5,
        isStandalone: false,
        manuscriptFile: 'manuscript.epub',
        castConfirmed: false,
        chapters: [],
        coverGradient: ['#3C194F', '#0F0E0D'],
        createdAt: '2026-05-17T00:00:00Z',
        updatedAt: '2026-05-17T00:00:00Z',
      },
      cast: {
        characters: [
          { id: 'narrator', name: 'Narrator', role: 'Third-person observer', color: 'narrator' },
        ],
      },
      manuscript: { wordCount: 0, format: 'epub' },
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
    });

    const store = makeStore();
    /* Pre-populate the manuscript slice as it would be after Upload →
       Analyse: uploadComplete set manuscriptId+title, then the (buggy)
       analyse completion set bookId via hydrateFromAnalysis. Cast stays
       empty — the no-op branch of cast-slice.ts:43 when payload.characters
       is absent / empty. Without the cast-non-empty leg in the layout
       short-circuit, the effect would skip the disk hydrate and the user
       would see "0 speaking characters detected" on confirm. */
    store.dispatch({
      type: 'manuscript/uploadComplete',
      payload: {
        manuscriptId: 'mns_test',
        title: 'The Floodmark',
        format: 'epub',
        wordCount: 100,
        sourceText: null,
      },
    });
    store.dispatch({
      type: 'manuscript/hydrateFromAnalysis',
      payload: {
        bookId: 'b1',
        manuscriptId: 'mns_test',
        title: 'The Floodmark',
        characters: [],
        chapters: [],
        sentences: [],
        phaseTimings: [],
      },
    });
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/confirm']}>
          <Routes>
            <Route path="/books/:bookId/confirm" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => {
      expect(getBookStateMock).toHaveBeenCalledWith('b1', expect.any(AbortSignal));
    });

    /* Disk roster landed in the cast slice — the user would now see
       1 speaking character (narrator) instead of "0 speaking
       characters detected". */
    await waitFor(() => {
      expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['narrator']);
    });
  });

  it('hydrates with an empty patch (but a real bookId) when revisions field is absent on the response', async () => {
    /* A freshly-imported book whose revisions.json doesn't exist yet
       returns `revisions: null` from getBookState. Layout still carries
       `bookId` through to hydrateFromBookState (bare `null` would lose the
       belt-and-braces bookId-mismatch guard's anchor — #3395 pass 2, N1),
       so the slice's fields land empty and `loaded` flips true, same as
       before, but `revisions.bookId` is now correctly 'b1' rather than
       untouched. */
    getBookStateMock.mockResolvedValue({
      state: {
        bookId: 'b1',
        manuscriptId: 'mns_test',
        title: 'the Coalfall Commission',
        author: 'Della Renwick',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: false,
        chapters: [],
        coverGradient: ['#3C194F', '#0F0E0D'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      cast: null,
      manuscript: null,
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
    });

    const store = makeStore();
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/cast']}>
          <Routes>
            <Route path="/books/:bookId/cast" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => {
      const s = store.getState();
      expect(s.revisions.loaded).toBe(true);
      expect(s.revisions.pending).toEqual([]);
      expect(s.revisions.drift).toEqual([]);
      expect(s.revisions.bookId).toBe('b1');
    });
  });

  /* #3435 (PR #3505 review pass 4, P4c) — a result for book A skipped
     because the slices held book B leaves them B's, ids and all
     (routes/index.tsx AnalysingRoute). Confirm for A must then read A from
     disk rather than take B's slices as A's. */
  it("Confirm for a book whose result was skipped reads it from disk while the slices still hold another book", async () => {
    getBookStateMock.mockImplementation(async (bookId: string) => ({
      state: {
        bookId,
        manuscriptId: bookId === 'b1' ? 'm1' : 'm2',
        title: bookId === 'b1' ? 'Book A' : 'Book B',
        castConfirmed: false,
        chapters: [],
      },
      cast: { characters: [{ id: 'a-villain', name: 'Villain', role: 'Antagonist', color: 'magenta' }] },
      manuscript: null,
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
    }));
    const store = makeStore();
    store.dispatch(
      manuscriptSlice.actions.hydrateFromBookState({
        state: { bookId: 'b2', manuscriptId: 'm2', title: 'Book B' } as never,
        sentences: null,
      }),
    );
    store.dispatch(castSlice.actions.hydrateCharacters([{ id: 'b-hero', name: 'Hero', role: 'Protagonist', color: 'peach' }]));
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'analysing', manuscriptId: 'm1' }));
    store.dispatch(uiActions.analysisComplete({ bookId: 'b1' }));
    expect(store.getState().ui.stage).toMatchObject({ kind: 'confirm', bookId: 'b1' });

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/confirm']}>
          <Routes>
            <Route path="/books/:bookId/confirm" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledWith('b1', expect.any(AbortSignal)));
    await waitFor(() => {
      const s = store.getState();
      expect([s.manuscript.bookId, s.manuscript.manuscriptId, s.manuscript.title]).toEqual(['b1', 'm1', 'Book A']);
      expect(s.cast.characters.map((c) => c.id)).toEqual(['a-villain']);
    });
  });
});

describe("Layout — an upload never leaves the old book's id on its manuscript (#3435)", () => {
  it('reopening the previous book after uploadComplete reads it from disk instead of treating it as loaded', async () => {
    getBookStateMock.mockImplementation(async (bookId: string) => ({
      state: { bookId, manuscriptId: 'm1', title: 'Book A', castConfirmed: false, chapters: [] },
      cast: { characters: [{ id: 'a-villain', name: 'Villain', role: 'Antagonist', color: 'magenta' }] },
      manuscript: null,
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
    }));
    const store = makeStore();
    store.dispatch(
      manuscriptSlice.actions.hydrateFromBookState({
        state: { bookId: 'b1', manuscriptId: 'm1', title: 'Book A' } as never,
        sentences: null,
      }),
    );
    store.dispatch(castSlice.actions.hydrateCharacters([{ id: 'a-villain', name: 'Villain', role: 'Antagonist', color: 'magenta' }]));
    store.dispatch(
      manuscriptSlice.actions.uploadComplete({
        bookId: 'b2',
        manuscriptId: 'm2',
        title: 'Book B',
        format: 'plaintext',
        wordCount: 10,
        sourceText: '',
      } as never),
    );
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'analysing', manuscriptId: 'm1' }));
    store.dispatch(uiActions.analysisComplete({ bookId: 'b1' }));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/confirm']}>
          <Routes>
            <Route path="/books/:bookId/confirm" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledWith('b1', expect.any(AbortSignal)));
    await waitFor(() => {
      const s = store.getState();
      expect([s.manuscript.bookId, s.manuscript.manuscriptId]).toEqual(['b1', 'm1']);
    });
  });
});

describe('Layout — revisions hydrate (plan 286)', () => {
  beforeEach(() => {
    pollRevisionsMock.mockResolvedValue({ drift: [] });
    pollRevisionsBulkMock.mockResolvedValue({ byBookId: {} });
    _resetRevisionsErrorToastedForTests(); // module-level: without this, a retry or test order leaks the OD2 set
  });

  it('book open dispatches hydrate with the normalised revisions (fileId/rev adopted)', async () => {
    getBookStateMock.mockResolvedValue(bookStateFor('b1', revState('b1', F1, 3, ['r1'])));
    const store = makeStore();
    openAt(store, 'b1');
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(store.getState().revisions).toMatchObject({ bookId: 'b1', fileId: F1, rev: 3 }));
    expect(store.getState().revisions.pending.map((p) => p.id)).toEqual(['r1']);
  });

  it('reopening a book always re-hydrates revisions, even with manuscript and cast already loaded', async () => {
    getBookStateMock.mockResolvedValue(bookStateFor('b1', revState('b1', null, 0, [])));
    const store = makeStore();
    openAt(store, 'b1');
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('b1'));
    getBookStateMock.mockResolvedValue(bookStateFor('b1', revState('b1', F1, 1, ['fresh'])));
    act(() => { store.dispatch(uiActions.goHome()); });
    openAt(store, 'b1');
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(store.getState().revisions.pending.map((p) => p.id)).toEqual(['fresh']));
  });

  it('a stage change within the same book (confirm → ready) does not re-read revisions', async () => {
    getBookStateMock.mockResolvedValue(bookStateFor('b1', revState('b1', null, 0, [])));
    const store = makeStore();
    openAt(store, 'b1');
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('b1'));
    act(() => { store.dispatch({ type: 'ui/openBook', payload: { id: 'b1', status: 'complete' } }); }); // → ready
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(getBookStateMock).toHaveBeenCalledTimes(1);
  });

  it('a failed reopen read is dropped silently (no toast); the poll repairs it', async () => {
    getBookStateMock.mockResolvedValue(bookStateFor('b1', revState('b1', null, 0, [])));
    const store = makeStore();
    openAt(store, 'b1');
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('b1'));
    getBookStateMock.mockRejectedValueOnce(new Error('boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    act(() => { store.dispatch(uiActions.goHome()); });
    openAt(store, 'b1');
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledTimes(2));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    warn.mockRestore();
    expect(store.getState().notifications.toasts).toEqual([]);
  });

  it('a reopen read cancelled by a stage change before it lands is re-issued, not skipped', async () => {
    getBookStateMock.mockResolvedValue(bookStateFor('b1', revState('b1', null, 0, [])));
    const store = makeStore();
    openAt(store, 'b1');
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('b1'));
    let resolveCancelled!: (v: unknown) => void;
    getBookStateMock
      .mockReturnValueOnce(new Promise((r) => (resolveCancelled = r)))
      .mockResolvedValueOnce(bookStateFor('b1', revState('b1', F1, 2, ['fresh'])));
    act(() => { store.dispatch(uiActions.goHome()); });
    openAt(store, 'b1'); // read #2 starts and stays in flight
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledTimes(2));
    act(() => { store.dispatch({ type: 'ui/openBook', payload: { id: 'b1', status: 'complete' } }); }); // stage change: cleanup cancels read #2
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledTimes(3)); // re-issued, because read #2 never landed
    await act(async () => { resolveCancelled(bookStateFor('b1', revState('b1', null, 0, []))); }); // the cancelled read lands late and is ignored
    await waitFor(() => expect(store.getState().revisions.pending.map((p) => p.id)).toEqual(['fresh']));
  });

  it('A7 — a read for another book cancelled before it lands does not let a return skip the first book\'s re-read', async () => {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, revState(id, null, 0, [])));
    const store = makeStore();
    openAt(store, 'bA');
    renderLayoutAt(store, 'bA');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('bA')); // bA's read landed
    getBookStateMock.mockImplementationOnce(() => new Promise(() => {})); // bB's read never lands
    openAt(store, 'bB');
    await waitFor(() => expect(getBookStateMock).toHaveBeenLastCalledWith('bB', expect.any(AbortSignal)));
    const callsBefore = getBookStateMock.mock.calls.length;
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, revState(id, F1, 1, ['back'])));
    openAt(store, 'bA'); // cancels bB's read; bA is still manuscript-ready, so this is the revisions-only path
    await waitFor(() => expect(getBookStateMock.mock.calls.length).toBe(callsBefore + 1));
    expect(getBookStateMock).toHaveBeenLastCalledWith('bA', expect.any(AbortSignal));
    await waitFor(() => expect(store.getState().revisions.pending.map((p) => p.id)).toEqual(['back']));
  });

  it('sequence guard — a slow reopen read on a legacy book does not erase the entry the user just recorded', async () => {
    getBookStateMock.mockResolvedValue(bookStateFor('b1', revState('b1', null, 0, [])));
    const store = makeStore();
    openAt(store, 'b1');
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('b1'));
    let resolveRead!: (v: unknown) => void;
    getBookStateMock.mockReturnValueOnce(new Promise((r) => (resolveRead = r)));
    act(() => { store.dispatch(uiActions.goHome()); });
    openAt(store, 'b1');
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledTimes(2)); // read in flight, carrying the pre-op seq
    act(() => { store.dispatch(revisionsActions.applyServerState(revState('b1', F1, 1, ['recorded']))); }); // the op lands first
    await act(async () => { resolveRead(bookStateFor('b1', revState('b1', null, 0, []))); }); // the stale snapshot lands after
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(store.getState().revisions.fileId).toBe(F1);
    expect(store.getState().revisions.pending.map((p) => p.id)).toEqual(['recorded']);
  });

  it('OD2 — an unreadable revisions.json toasts the server sentence once per book per session', async () => {
    const msg = "This book's A/B review history couldn't be read, so its pending reviews aren't shown.";
    getBookStateMock.mockResolvedValue(bookStateFor('b9', null, { revisionsError: msg }));
    const store = makeStore();
    openAt(store, 'b9');
    renderLayoutAt(store, 'b9');
    await waitFor(() => expect(store.getState().notifications.toasts.map((t) => t.message)).toEqual([msg]));
    act(() => { store.dispatch(notificationsActions.dismissByKey('revisions-unreadable-b9')); });
    act(() => { store.dispatch(uiActions.goHome()); });
    openAt(store, 'b9');
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledTimes(2));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(store.getState().notifications.toasts).toEqual([]);
  });

  it('OD2 — a newer-schema file toasts its own upgrade sentence', async () => {
    const upgrade = 'revisions.json declares schema=99 but this server only understands up to schema=1. Refusing to read it — upgrade the server before editing this book.';
    getBookStateMock.mockResolvedValue(bookStateFor('b8', null, { revisionsError: upgrade }));
    const store = makeStore();
    openAt(store, 'b8');
    renderLayoutAt(store, 'b8');
    await waitFor(() => expect(store.getState().notifications.toasts.map((t) => t.message)).toEqual([upgrade]));
  });

  it("book B never shows book A's pending in the rendered UI (selector scoping)", async () => {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, revState(id, F1, 1, id === 'bA' ? ['a-take'] : [])));
    const store = makeStore();
    openAt(store, 'bA');
    renderLayoutAt(store, 'bA');
    fireEvent.click(await screen.findByTestId('status-pill'));
    await waitFor(() => expect(within(screen.getByTestId('status-popover-revisions')).getByText(/1 revision pending/)).toBeInTheDocument());
    openAt(store, 'bB'); // the cache still holds bA's entry until bB's hydrate lands
    /* Open the popover if it is not already open (clicking an open one would close it).
       With the scoped selector bB has no pending, so the pill may not render at all. */
    const pill = screen.queryByTestId('status-pill');
    if (pill && !screen.queryByTestId('status-popover-revisions')) fireEvent.click(pill);
    expect(screen.queryByText(/revisions? pending/)).toBeNull();
  });
});

describe('Layout — the "already loaded" short-circuit reads the loaded-book pair (#3519)', () => {
  const eliza = { id: 'b1-old', name: 'Stale', role: '', color: 'narrator' as const };
  const cases = [
    {
      name: 'the manuscript id matches the stage but the pair names another book',
      status: 'cast_pending',
      loadedBook: { loadedBookId: 'b2', loadedManuscriptId: 'mns_b2' },
    },
    /* After a reload nothing is in memory, so a book mid-analysis is read in
       full too: that read is what fills the pair there. */
    {
      name: 'a reload on the analysing stage left the pair empty',
      status: 'analysing',
      loadedBook: undefined,
    },
  ];

  it.each(cases)('issues a full read when $name', async ({ status, loadedBook }) => {
    getBookStateMock.mockResolvedValue(bookStateFor('b1', revState('b1', F1, 1, [])));
    const store = makeStore([], { manuscript: restoredManuscript('b1'), loadedBook });
    store.dispatch(castActions.hydrateCharacters([eliza]));
    act(() => { store.dispatch({ type: 'ui/openBook', payload: { id: 'b1', status } }); });
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(store.getState().revisions.fileId).toBe(F1)); // the read landed
    // A revisions-only read would leave the pair and the cast as they were.
    const readPair = { loadedBookId: 'b1', loadedManuscriptId: 'mns_b1' };
    expect(store.getState().loadedBook).toEqual(readPair);
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['eliza']);
  });
});

/* #3519 — while the slices hold another book than the stage names, an edit in
   the routed view would be dropped by the persistence gate, so the view is
   inert under a loading overlay instead. */
describe('Layout — edits are gated while the slices do not hold the stage book (#3519)', () => {
  function renderWithView(store: ReturnType<typeof makeStore>) {
    return render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/cast']}>
          <Routes>
            <Route path="*" element={<Layout />}>
              <Route path="*" element={<button type="button" data-testid="routed-view">Edit</button>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
  }
  const open = (store: ReturnType<typeof makeStore>, id: string, status = 'complete') =>
    act(() => { store.dispatch({ type: 'ui/openBook', payload: { id, status } }); });
  const hydrateFor = (id: string) =>
    manuscriptActions.hydrateFromBookState({
      state: bookStateFor(id, null).state as never,
      sentences: null,
    });
  const neverLands = () => new Promise<never>(() => {});
  const view = () => screen.findByTestId('routed-view');
  const expectGated = async () => {
    const el = await view();
    expect(screen.getByTestId('book-loading')).toBeInTheDocument();
    expect(el.closest('[inert]')).toHaveAttribute('aria-busy', 'true');
  };
  const expectInteractive = async () => {
    const el = await view();
    expect(screen.queryByTestId('book-loading')).toBeNull();
    expect(el.closest('[inert]')).toBeNull();
    expect(el.closest('[aria-busy]')).toBeNull();
  };

  it.each([
    ['ready', 'complete'],
    ['confirm', 'cast_pending'],
  ])('gates the %s view until the slices hold its book', async (kind, status) => {
    getBookStateMock.mockImplementation(neverLands);
    const store = makeStore();
    store.dispatch(hydrateFor('b2'));
    open(store, 'b1', status);
    expect(store.getState().ui.stage.kind).toBe(kind);
    renderWithView(store);

    await expectGated();
    expect(await within(screen.getByTestId('book-loading')).findByText('Loading this book…')).toBeInTheDocument();
    /* Global chrome stays usable: the user can leave while the book loads. */
    expect(screen.getByRole('banner').closest('[inert]')).toBeNull();

    act(() => { store.dispatch(hydrateFor('b1')); });
    await expectInteractive();
  });

  it('keeps the same view element when the gate clears (no remount)', async () => {
    getBookStateMock.mockImplementation(neverLands);
    const store = makeStore();
    store.dispatch(hydrateFor('b2'));
    open(store, 'b1');
    renderWithView(store);
    const before = await view();
    act(() => { store.dispatch(hydrateFor('b1')); });
    expect(await view()).toBe(before);
  });

  it('does not gate a render of the book the slices already hold', async () => {
    getBookStateMock.mockImplementation(neverLands);
    const store = makeStore();
    store.dispatch(hydrateFor('b1'));
    open(store, 'b1');
    renderWithView(store);
    await expectInteractive();
  });

  /* A landed empty read (a 404, or a fresh mock boot) with no other book held
     moves nothing in the pair, so the gate has to clear on the read itself. */
  it.each([
    ['a fresh session', undefined],
    ['a reload whose restored manuscript names this book', { manuscript: restoredManuscript('b1') }],
  ])('clears the gate once an empty read lands in %s', async (_name, preloaded) => {
    let land: (v: null) => void = () => {};
    getBookStateMock.mockImplementation(() => new Promise((resolve) => { land = resolve; }));
    const store = makeStore([], preloaded);
    open(store, 'b1');
    renderWithView(store);
    await expectGated();
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalled());

    await act(async () => { land(null); });
    await expectInteractive();
  });

  it("does not carry one book's empty read over to the next book", async () => {
    getBookStateMock.mockResolvedValueOnce(null).mockImplementation(neverLands);
    const store = makeStore();
    open(store, 'b1');
    renderWithView(store);
    await view();
    await waitFor(() => expect(screen.queryByTestId('book-loading')).toBeNull());

    open(store, 'b2');
    await expectGated();
    /* The empty read stamped b1 on the (empty) slices, and b2's read never
       landed, so they still hold b1 on the way back. */
    open(store, 'b1');
    await expectInteractive();
  });

  /* A re-parse clears the pair and the manuscript and leaves the old book's rows
     and change log behind; an empty read of another book must not name that
     book over them, or the writers that ask the pair treat A's residue as its own. */
  it("does not name the empty book over a re-parsed book's leftover rows and change log", async () => {
    getBookStateMock.mockResolvedValueOnce(null);
    const store = makeStore();
    store.dispatch(hydrateFor('a'));
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId: 'a',
        chapters: [
          { id: 1, title: 'A one', duration: '00:01:00', state: 'done', progress: 1, characters: {} },
          { id: 2, title: 'A two', duration: '00:01:00', state: 'done', progress: 1, characters: {} },
        ] as never,
        completedSlugs: [],
        characters: [],
      }),
    );
    store.dispatch(changeLogActions.appendLogEvent({ id: 'a-evt', type: 'import' } as never));
    store.dispatch(manuscriptActions.reset());
    expect(store.getState().loadedBook.loadedBookId).toBeNull();
    expect(store.getState().chapters.chapters).toHaveLength(2);

    open(store, 'b1');
    renderWithView(store);
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalled());
    await waitFor(() => expect(store.getState().chapters.currentBookId).toBe('b1'));

    expect(store.getState().chapters.chapters).toEqual([]);
    expect(store.getState().changeLog.events).toEqual([]);
  });
});

/* #6857 — the yes to a delete lost its answer, and so did the read of the cast after it. The
   server has cleared Eliza's voice; the page still holds it. */
describe('Layout — a delete from My voices that lost its answer', () => {
  const voiced = {
    id: 'eliza', name: 'Eliza', role: '', color: 'narrator',
    voiceUuid: 'lib-1', overrideTtsVoices: { qwen: { name: 'qwen-lib-1' } },
  };

  it.each([
    ['the user goes back to the book', false],
    ['the book is on screen', true],
  ])('saves no cast before the book was read again: %s', async (_name, onScreen) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockResolvedValue(bookStateFor('b1', null, { cast: { characters: [voiced] } }));
      const store = makeStore([persistenceMiddleware]);
      /* Ready, not Confirm: Confirm saves its own voice match. */
      const open = () =>
        act(() => { store.dispatch(uiActions.openBook({ id: 'b1', status: 'complete' })); });
      open();
      renderLayoutAt(store, 'b1');
      const row = () => store.getState().cast.characters[0];
      await waitFor(() => expect(row()?.voiceUuid).toBe('lib-1'));
      if (!onScreen) act(() => { store.dispatch(uiActions.goHome()); });

      deleteVoiceLibraryMock.mockRejectedValue(new TypeError('Failed to fetch'));
      getBookStateMock.mockRejectedValue(new TypeError('Failed to fetch'));
      await act(async () => {
        await store.dispatch(
          deleteLibraryVoiceFlow({ voiceUuid: 'lib-1', usageDigest: 'd-1' }) as never,
        );
      });
      if (!onScreen) open();
      expect(await screen.findByTestId('book-loading')).toBeInTheDocument();

      act(() => { store.dispatch(castActions.updateCharacter({ ...row(), color: 'peach' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      const castPuts = () => putBookStateMock.mock.calls.filter(([, req]) => req.slice === 'cast');
      expect(castPuts()).toEqual([]);
      expect(screen.getByTestId('book-loading')).toBeInTheDocument();

      /* The connection is back: Layout's own retry reads the book. */
      getBookStateMock.mockResolvedValue(bookStateFor('b1', null));
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      await waitFor(() => expect(screen.queryByTestId('book-loading')).toBeNull());
      expect(row().voiceUuid).toBeUndefined();

      act(() => { store.dispatch(castActions.updateCharacter({ ...row(), color: 'peach' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(castPuts()).toHaveLength(1);
      expect(JSON.stringify(castPuts())).not.toContain('lib-1');
    } finally {
      vi.mocked(console.error).mockRestore();
      vi.mocked(console.warn).mockRestore();
    }
  });
});

/* #3519 — Layout renders the profile drawer and other editing surfaces outside
   the gated wrapper, over the same held slices, so the same gate holds them
   back. Their reads never land here: the test moves the pair itself. */
describe('Layout — editing surfaces outside the view are gated with it (#3519)', () => {
  const neverLands = () => new Promise<never>(() => {});
  /* `narrator` exists in both books under a different name; `eliza` carries the
     voice the match drawer and the duplicate review need. */
  const castOf = (bookId: string): Character[] => [
    { id: 'narrator', name: `Narrator of ${bookId}`, role: '', color: 'narrator' },
    { id: 'eliza', name: 'Eliza', role: '', color: 'narrator', voiceId: 'v-eliza' },
  ];
  const chapter = {
    id: 1,
    title: 'The Lee Shore',
    duration: '00:05:00',
    state: 'done',
    progress: 1,
    characters: { eliza: 'done' },
  } as unknown as Chapter;
  const seriesBook = (bookId: string) =>
    ({ bookId, title: `Book ${bookId}`, author: 'Della Renwick', series: 'The Hollow Tide', seriesPosition: 1,
      isStandalone: false, status: 'complete', chapterCount: 1, completedChapters: 1, characterCount: 2,
      voiceCount: 1, lastWorkedOn: 'today', coverGradient: ['#000', '#fff'], tags: [] }) as unknown as LibraryBook;
  const library = {
    authors: [{ name: 'Della Renwick', series: [{ name: 'The Hollow Tide', books: [seriesBook('b1'), seriesBook('b2')] }] }],
  } as unknown as LibraryResponse;
  /* One voice reused across the series, under two names the duplicate detector
     reads as the same person (an identical name counts as already linked). */
  const voices = [['b1', 'Eliza Gray'], ['b2', 'Eliza Grayson']].map(
    ([bookId, character]) =>
      ({ id: 'v-eliza', character, bookId, bookTitle: `Book ${bookId}`, attributes: [],
        ttsVoice: { provider: 'kokoro', name: 'af_heart' } }) as unknown as Voice,
  );

  beforeEach(() => {
    getBookStateMock.mockImplementation(neverLands);
    pollRevisionsMock.mockImplementation(neverLands);
    getChapterAudioPreviousMock.mockResolvedValue(null);
    vi.mocked(api.getLibrary).mockResolvedValue(library);
    vi.mocked(api.getVoices).mockResolvedValue({ voices, dropped: [] } as never);
    /* jsdom implements no media playback; the mini player calls all three. */
    vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(window.HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup(); // unmount while the media stubs are still in place
    vi.restoreAllMocks();
    profileDrawerStub.on = false;
    vi.mocked(api.getLibrary).mockImplementation(async () => ({ authors: [] }) as never);
    vi.mocked(api.getVoices).mockImplementation(async () => ({ voices: [], dropped: [] }) as never);
  });

  type Store = ReturnType<typeof makeStore>;
  /* Move the pair, with the cast and chapters, as the layout's read does. */
  const hold = (store: Store, id: string) =>
    act(() => {
      store.dispatch(
        manuscriptActions.hydrateFromBookState({
          state: bookStateFor(id, null).state as never,
          sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'The tide turned.' }],
        }),
      );
      store.dispatch(castActions.hydrateCharacters(castOf(id)));
      store.dispatch(chaptersSlice.actions.setChapters([chapter]));
    });
  const open = (store: Store, id: string) =>
    act(() => { store.dispatch({ type: 'ui/openBook', payload: { id, status: 'complete' } }); });
  function OpenFixAudio() {
    const { openFixCharacterAudio } = useOutletContext<LayoutContext>();
    return (
      <button type="button" data-testid="open-fix-audio" onClick={() => openFixCharacterAudio({ characterId: 'eliza' })} />
    );
  }
  async function renderApp(store: Store) {
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/cast']}>
          <Routes>
            <Route path="*" element={<Layout />}>
              <Route path="*" element={<OpenFixAudio />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    await screen.findAllByRole('banner'); // past the boot splash (some surfaces add one)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); // mount hydrates land
  }

  it('does not render the profile drawer over the held book, and opens it on the new book once the read lands', async () => {
    const store = makeStore();
    hold(store, 'b2');
    open(store, 'b1');
    act(() => { store.dispatch(uiActions.setOpenProfileId('narrator')); });
    await renderApp(store);

    expect(screen.getByTestId('book-loading')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename character' })).toBeNull();
    expect(screen.queryByText('Narrator of b2')).toBeNull();

    hold(store, 'b1');
    expect(await screen.findByRole('button', { name: 'Rename character' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Narrator of b1' })).toBeInTheDocument();
  });

  /* #6243 — an old Assign left Bob holding Eliza's voice id, so Bob finds Eliza's card. */
  it.each([
    ['eliza', true],
    ['bob', false],
  ])('offers the duplicate review of a card on the profile of its character only (%s: %s)', async (id, shown) => {
    const store = makeStore();
    profileDrawerStub.on = true;
    hold(store, 'b1');
    open(store, 'b1');
    act(() => {
      store.dispatch(
        castActions.hydrateCharacters([
          ...castOf('b1'),
          { id: 'bob', name: 'Bob', role: '', color: 'narrator', voiceId: 'v-eliza', matchedFrom: { bookTitle: 'Book b1' } } as never,
        ]),
      );
    });
    await renderApp(store);
    act(() => { store.dispatch(uiActions.setOpenProfileId(id)); });
    fireEvent.click(await screen.findByTestId('mock-profile-review-duplicate'));
    expect(!!screen.queryByText('Same person across books?')).toBe(shown);
  });

  /* Surfaces whose open state is in the store, which a book switch leaves set. */
  const storeSurfaces: [string, (store: Store) => void, () => HTMLElement | null][] = [
    [
      'the match detail drawer',
      (s) => s.dispatch(uiActions.setMatchDetailFor('eliza')),
      () => screen.queryByText(/Why we matched/),
    ],
    [
      'the start-generation prompt',
      (s) => s.dispatch(uiActions.openStartGenPrompt()),
      () => screen.queryByText('Choose the voice model'),
    ],
    [
      'the voice-readiness gate',
      (s) => s.dispatch(uiActions.openVoiceReadinessGate({ bookId: 'b1' })),
      () => screen.queryByTestId('voice-readiness-gate'),
    ],
    [
      'the clone-readiness gate',
      (s) => s.dispatch(uiActions.openCloneReadinessGate({ bookId: 'b1' })),
      () => screen.queryByTestId('clone-readiness-gate'),
    ],
    [
      'the chapter regenerate modal',
      (s) => s.dispatch(uiActions.setRegenChapter(chapter)),
      () => screen.queryByText(/CH 01 ·/),
    ],
    [
      'the character regenerate modal',
      (s) => s.dispatch(uiActions.setRegenCharacterCtx({ characterId: 'eliza' })),
      () => screen.queryByText('Regenerate character'),
    ],
    [
      'the drift report',
      (s) => {
        s.dispatch(
          revisionsActions.applyBackgroundPoll({
            bookId: 'b1',
            drift: [
              { id: 'drift:b1:1:eliza:voice', bookId: 'b1', characterId: 'eliza', chapterId: 1, chapterTitle: 'The Lee Shore',
                severity: 'moderate', factor: 'voice', factorLabel: 'Voice', description: 'Voice changed.', autoQueueable: false,
                detected: '2026-01-01T00:00:00Z', suggestedAction: 'regenerate_chapter',
                snapshot: { voiceId: 'old', tone: { warmth: 40, pace: 50 }, attributes: [] },
                current: { voiceId: 'new', tone: { warmth: 40, pace: 50 }, attributes: [] } } as unknown as DriftEvent,
            ],
          }),
        );
        s.dispatch(uiActions.setShowDriftReport(true));
      },
      () => screen.queryByText(/1 chapter flagged/),
    ],
    [
      'the A/B player',
      (s) => {
        s.dispatch(
          revisionsActions.applyServerState({
            ...revState('b1', F1, 1, []),
            pending: [{ id: 'r1', chapterId: 1, characterId: 'eliza', triggeredBy: 'Voice change', segments: [], playable: true, hasPreviousAudio: true }],
          } as never),
        );
        s.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 1 }));
      },
      () => screen.queryByTestId('revision-diff-player'),
    ],
    [
      'the mini player',
      (s) => s.dispatch(uiActions.setCurrentTrack(1)),
      () => screen.queryByTestId('mini-player-volume-toggle'),
    ],
  ];
  it.each(storeSurfaces)('holds back %s until the read lands', async (_name, openSurface, find) => {
    const store = makeStore();
    hold(store, 'b2');
    open(store, 'b1');
    act(() => { openSurface(store); });
    await renderApp(store);

    expect(find()).toBeNull();

    /* The same open state shows the surface once the slices hold the book. */
    hold(store, 'b1');
    await waitFor(() => expect(find()).not.toBeNull());
  });

  /* The report's series scope lists the drift of the series' other books; its
     regenerate pills carry the event's own book. */
  it.each([
    ['regenerate', 'drift-regen-', 'moderate'],
    ['auto-regenerate', 'drift-auto-regen-', 'severe'],
  ])('queues a series drift %s for the event book, not the open one', async (_name, testIdPrefix, severity) => {
    const store = makeStore();
    hold(store, 'b1');
    open(store, 'b1');
    await renderApp(store);
    const eventId = 'drift:b2:1:eliza:voice';
    act(() => {
      store.dispatch(
        revisionsActions.applyBackgroundPoll({
          bookId: 'b2',
          drift: [
            { id: eventId, bookId: 'b2', characterId: 'eliza', chapterId: 1, chapterTitle: 'The Lee Shore',
              severity, factor: 'voice', factorLabel: 'Voice', description: 'Voice changed.', autoQueueable: severity === 'severe',
              detected: '2026-01-01T00:00:00Z', suggestedAction: 'regenerate_chapter',
              snapshot: { voiceId: 'old', tone: { warmth: 40, pace: 50 }, attributes: [] },
              current: { voiceId: 'new', tone: { warmth: 40, pace: 50 }, attributes: [] } } as unknown as DriftEvent,
          ],
        }),
      );
      store.dispatch(uiActions.setDriftReportScope('series'));
      store.dispatch(uiActions.setShowDriftReport(true));
    });
    const posted: { entries: { bookId: string; chapterId: number }[] }[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).endsWith('/api/queue/enqueue')) {
        posted.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ entries: [], paused: false }), { status: 200 });
      }
      return realFetch(input, init);
    });

    fireEvent.click(await screen.findByTestId(`${testIdPrefix}${eventId}`));

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].entries.map((e) => [e.bookId, e.chapterId])).toEqual([['b2', 1]]);
  });

  /* A surface that was open on book A is closed by the switch to B: its ids
     (character, chapter, revision) are A's, so it must not show again over B
     once B's read lands and the gate clears. The two readiness gates name
     their own book and the mini player belongs to no gate-held book; they stay. */
  it.each(
    storeSurfaces.filter(([name]) => !/readiness gate|mini player/.test(name)),
  )('does not bring back %s over the next book once its read lands', async (_name, openSurface, find) => {
    const store = makeStore();
    hold(store, 'b1');
    open(store, 'b1');
    await renderApp(store);
    act(() => { openSurface(store); });
    await waitFor(() => expect(find()).not.toBeNull());

    open(store, 'b2');
    expect(screen.getByTestId('book-loading')).toBeInTheDocument();
    hold(store, 'b2');
    await waitFor(() => expect(screen.queryByTestId('book-loading')).toBeNull());

    expect(find()).toBeNull();
  });

  /* Surfaces opened from inside a loaded book (Layout's own state, or slice
     state), still open when the stage moves on. */
  it.each<[string, (store: Store) => void, (store: Store) => void, () => HTMLElement | null]>([
    [
      'the fix-audio modal',
      () => fireEvent.click(screen.getByTestId('open-fix-audio')),
      () => {},
      () => screen.queryByTestId('fix-audio-backdrop'),
    ],
    [
      'the reassign-lines modal',
      (s) => {
        act(() => { s.dispatch(uiActions.setOpenProfileId('narrator')); });
        fireEvent.click(screen.getByTestId('mock-profile-reassign'));
      },
      () => {},
      () => screen.queryByRole('dialog', { name: 'Reassign lines' }),
    ],
    [
      'the duplicate review',
      (s) => {
        act(() => { s.dispatch(uiActions.setOpenProfileId('eliza')); });
        fireEvent.click(screen.getByTestId('mock-profile-review-duplicate'));
      },
      /* A `?profile=` link keeps the review's pair resolvable on the next book. */
      (s) => s.dispatch(uiActions.setOpenProfileId('eliza')),
      () => screen.queryByText('Same person across books?'),
    ],
    [
      'the bulk-reassign undo banner',
      (s) =>
        act(() => {
          s.dispatch(
            manuscriptActions.setSentencesCharacterBulk({
              keys: [{ chapterId: 1, sentenceId: 1 }],
              characterId: 'eliza',
              targetLabel: 'Eliza',
            }),
          );
        }),
      () => {},
      () => screen.queryByText(/Reassigned 1 line to Eliza/),
    ],
    [
      'the pause-analysis prompt of a regenerate',
      (s) => {
        act(() => {
          s.dispatch(
            analysisActions.setActiveStream({
              bookId: 'bX', manuscriptId: 'mns_bX', phaseId: 0, phaseLabel: 'Reading', phaseProgress: 0,
              remainingMs: null, lastTickAt: Date.now(), state: 'running', engine: 'local',
            }),
          );
          s.dispatch(uiActions.setRegenChapter(chapter));
        });
        fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
      },
      () => {},
      () => screen.queryByText('Pause analysis to generate?'),
    ],
  ])('closes off %s when the stage moves to a book the slices do not hold', async (_name, openSurface, afterMove, find) => {
    profileDrawerStub.on = true;
    const store = makeStore();
    hold(store, 'b1');
    open(store, 'b1');
    await renderApp(store);
    openSurface(store);
    expect(find()).not.toBeNull();

    open(store, 'b2');
    act(() => { afterMove(store); });

    expect(screen.getByTestId('book-loading')).toBeInTheDocument();
    expect(find()).toBeNull();

    /* ...and the next book's read landing does not bring it back. */
    hold(store, 'b2');
    await waitFor(() => expect(screen.queryByTestId('book-loading')).toBeNull());
    expect(find()).toBeNull();
  });
});

/* #3774 H' -- the include origin lives on the SERVER (the include's start POST
   carries it; GET /analysis/state reports it for the live run), because the client
   snapshot is rebuilt from that answer on every arrival at a book the manuscript
   slice does not hold: a book switch, a reload, a second tab. The block on the
   Generate view's job-start controls reads `subsetOrigin === 'include'` off that
   snapshot (generation.test.tsx pins the view side). */
describe('Layout -- the analysis hydrate keeps the include origin (#3774)', () => {
  const liveSubset = (over: Record<string, unknown> = {}) => ({
    manuscriptId: 'mns_bA', phaseId: 1, phaseLabel: 'server label', phaseProgress: 0.4, state: 'running',
    kind: 'subset', subsetChapterIds: [3], subsetOrigin: 'include', lastTickAt: Date.now(), ...over,
  });
  const snapshotOf = (store: ReturnType<typeof makeStore>) => store.getState().analysis.activeStream;
  const bookReads = () => getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, revState(id, null, 0, [])));

  it('a fresh hydrate (a reload, a second tab) copies the server\'s subsetOrigin into the snapshot', async () => {
    bookReads();
    getAnalysisStateMock.mockResolvedValue(liveSubset());
    const store = makeStore();
    openAt(store, 'bA');
    renderLayoutAt(store, 'bA');
    await waitFor(() => expect(snapshotOf(store)).toMatchObject({ bookId: 'bA', kind: 'subset', subsetOrigin: 'include', serverConfirmed: true }));
  });

  it('a REAL book switch away and back replaces the snapshot with the server\'s, origin kept', async () => {
    bookReads();
    getAnalysisStateMock.mockImplementation(async (id: string) => (id === 'bA' ? liveSubset() : null));
    const store = makeStore();
    openAt(store, 'bA');
    renderLayoutAt(store, 'bA');
    await waitFor(() => expect(snapshotOf(store)?.subsetOrigin).toBe('include'));
    /* what the Generate view's own include start left in the slot */
    act(() => {
      store.dispatch(analysisActions.setActiveStream({
        bookId: 'bA', manuscriptId: 'mns_bA', phaseId: 0, phaseLabel: 'client label', phaseProgress: 0, remainingMs: null,
        lastTickAt: Date.now(), state: 'running', kind: 'subset', subsetChapterIds: [3], subsetOrigin: 'include',
      }));
    });
    openAt(store, 'bB');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('bB')); // bB's full load landed: the slice no longer holds bA
    expect(snapshotOf(store)?.phaseLabel).toBe('client label'); // bB has no analysis, so the slot is untouched
    openAt(store, 'bA');
    await waitFor(() => expect(snapshotOf(store)?.phaseLabel).toBe('server label')); // replaced by the hydrate
    expect(snapshotOf(store)).toMatchObject({ bookId: 'bA', kind: 'subset', state: 'running', subsetOrigin: 'include' });
  });

  it('#5156 — a reload copies the server\'s model and modelPhaseId pair into the snapshot', async () => {
    bookReads();
    getAnalysisStateMock.mockResolvedValue(
      liveSubset({ kind: 'main', state: 'paused', model: 'gemma-4-26b-a4b-it', modelPhaseId: 0 }),
    );
    /* A confirmed book surfaces only a running analysis, so this book is unconfirmed. */
    getBookStateMock.mockImplementation(async (id: string) => {
      const res = bookStateFor(id, revState(id, null, 0, []));
      return { ...res, state: { ...res.state, castConfirmed: false } };
    });
    const store = makeStore();
    openAt(store, 'bA');
    renderLayoutAt(store, 'bA');
    await waitFor(() => expect(snapshotOf(store)).toMatchObject({ state: 'paused', model: 'gemma-4-26b-a4b-it', modelPhaseId: 0 }));
  });

  it('#5156 — a server answer without the pair yields a snapshot with neither field', async () => {
    bookReads();
    getAnalysisStateMock.mockResolvedValue(liveSubset());
    const store = makeStore();
    openAt(store, 'bA');
    renderLayoutAt(store, 'bA');
    await waitFor(() => expect(snapshotOf(store)?.serverConfirmed).toBe(true));
    expect(snapshotOf(store)).not.toHaveProperty('model');
    expect(snapshotOf(store)).not.toHaveProperty('modelPhaseId');
  });

  it('a server answer for a re-analyse run carries subsetOrigin reanalyse', async () => {
    bookReads();
    getAnalysisStateMock.mockResolvedValue(liveSubset({ subsetOrigin: 'reanalyse' }));
    const store = makeStore();
    openAt(store, 'bA');
    renderLayoutAt(store, 'bA');
    await waitFor(() => expect(snapshotOf(store)?.subsetOrigin).toBe('reanalyse'));
  });

  /* Second-tab wedge: the tab that started the include closed mid-run, so nothing ever clears
     the other tab's broadcast copy. A hydrate that finds NO live subset run clears it -- but
     only a copy that has gone quiet (a live run's snapshot is ticked every few seconds), so a
     book switch in the window between the click and the server registering the job cannot
     drop the include's own fresh snapshot. */
  describe('a hydrate that reports no live subset run', () => {
    const includeSnapshot = (lastTickAt: number) => ({
      bookId: 'bA', manuscriptId: 'mns_bA', phaseId: 0, phaseLabel: 'mirrored', phaseProgress: 0, remainingMs: null,
      lastTickAt, state: 'running' as const, kind: 'subset' as const, subsetChapterIds: [3], subsetOrigin: 'include' as const,
      serverConfirmed: true as boolean | undefined,
    });
    const arriveWith = async (snap: ReturnType<typeof includeSnapshot>, serverAnswer: unknown) => {
      bookReads();
      getAnalysisStateMock.mockResolvedValue(serverAnswer);
      const store = makeStore();
      store.dispatch(analysisActions.setActiveStream(snap));
      openAt(store, 'bA');
      renderLayoutAt(store, 'bA');
      await waitFor(() => expect(getAnalysisStateMock).toHaveBeenCalledWith('bA'));
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      return store;
    };

    it('clears a stale (quiet) include snapshot for this book when the server has nothing', async () => {
      const store = await arriveWith(includeSnapshot(Date.now() - 60_000), null);
      expect(snapshotOf(store)).toBeNull();
    });

    it('clears it when the server reports a paused run on a confirmed book (the cold-boot gate returns early)', async () => {
      const store = await arriveWith(includeSnapshot(Date.now() - 60_000), liveSubset({ state: 'paused' }));
      expect(snapshotOf(store)).toBeNull();
    });

    it('keeps a quiet include snapshot the server never confirmed (the job has not registered yet)', async () => {
      const store = await arriveWith({ ...includeSnapshot(Date.now() - 60_000), serverConfirmed: undefined }, null);
      expect(snapshotOf(store)).toMatchObject({ subsetOrigin: 'include', phaseLabel: 'mirrored' });
    });

    it('keeps a fresh include snapshot (the click-to-registration window)', async () => {
      const store = await arriveWith(includeSnapshot(Date.now()), null);
      expect(snapshotOf(store)).toMatchObject({ subsetOrigin: 'include', phaseLabel: 'mirrored' });
    });

    it('never touches another book\'s snapshot or a non-include one', async () => {
      const other = await arriveWith({ ...includeSnapshot(Date.now() - 60_000), bookId: 'bZ' }, null);
      expect(snapshotOf(other)).toMatchObject({ bookId: 'bZ' });
      const reanalyse = await arriveWith({ ...includeSnapshot(Date.now() - 60_000), subsetOrigin: 'reanalyse' as never }, null);
      expect(snapshotOf(reanalyse)).toMatchObject({ subsetOrigin: 'reanalyse' });
    });
  });
});

/* #3395 pass 5, minor c (kept — full-load path) — the failed-read notice
   belongs to the book whose read failed; leaving that book must take the
   notice with it. Adapted to `bookStateFor`: the rest of the describe block
   this test came from (#3395 pass 3, R1/R1b/R2 — the revisions persistence
   races) pinned the pre-cutover per-book hydrate machinery this task
   deletes from the layout effect; those cases are
   replaced by the revisions-slice cache tests (Task 12) and the thunk tests
   (Task 14). This one test exercises the FULL-LOAD retry/notice path, which
   Task 18 keeps unchanged (OD3). */
describe('Layout — full-load hydrate failure notice (#3395 pass 5, minor c)', () => {
  it('the failed-read notice is dismissed when the user moves on to another book', async () => {
    getBookStateMock.mockImplementation(async (id: string) => {
      if (id === 'book-A') throw new Error('disk error');
      return bookStateFor(id, revState(id, null, 0, []));
    });
    const store = makeStore();
    openAt(store, 'book-A');
    renderLayoutAt(store, 'book-A');
    const failedToast = () =>
      store.getState().notifications.toasts.find((t) => t.dedupeKey === 'revisions-hydrate-failed');
    await waitFor(() => expect(failedToast()).toBeDefined());

    openAt(store, 'book-B');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('book-B'));
    expect(failedToast()).toBeUndefined();
  });
});

/* Task 6 (fix round 1, finding 2) — the first-load library-hydrate dispatcher
   (the .catch() on api.getLibrary() in Layout's own mount effect) had zero
   coverage. Typecheck can't substitute: `status` is optional on the
   hydrateError payload, so `{ message }` alone compiles fine even if the
   `status: e instanceof ApiError ? e.status : undefined` line were deleted
   outright. Only a runtime assertion on the dispatched payload closes that
   gap. */
describe('Layout — first-load library hydrate carries the ApiError status (task-6)', () => {
  it('dispatches hydrateError with status: 401 when getLibrary rejects with an ApiError', async () => {
    vi.mocked(api.getLibrary).mockRejectedValueOnce(new ApiError('nope', 401));

    const store = makeStore();
    /* The 'books' stage, no :bookId — sidesteps the separate per-book
       getBookState hydration path (unrelated to this test, and
       getBookStateMock is .mockReset() in the top-level beforeEach so it has
       no implementation here) and keeps this test scoped to Layout's own
       first-load library-hydrate effect. */
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => {
      // fromServer: false — #2278 review round 3, Finding 3 threaded a third
      // field through this same dispatch; `new ApiError('nope', 401)` above
      // never went through apiErrorFromResponse, so it defaults false.
      expect(store.getState().library.error).toEqual({ message: 'nope', status: 401, fromServer: false });
    });
  });
});

/* Pairs with #2023 (docs/testing/fs38-wave3-onbox-acceptance.md §5 Section C,
   C-05) — the orphaned-characterId fallback banner's whole hydrate seam had
   ZERO coverage: deleting `dispatch(castActions.setOrphanedCharacterFallbacks(…))`
   from layout.tsx's getBookState handler left all 4492 frontend tests AND the
   new e2e spec green, because the e2e spec dispatches the reducer directly
   (bypassing layout — see its own corrected comment) and no unit test ever
   drove layout's own hydrate path for this field. This is that missing case. */
describe('Layout — per-book hydration: orphaned-characterId fallback banner (#2023)', () => {
  it('dispatches castActions.setOrphanedCharacterFallbacks from a getBookState response', async () => {
    getBookStateMock.mockResolvedValue({
      state: {
        bookId: 'b1',
        manuscriptId: 'mns_test',
        title: 'the Coalfall Commission',
        author: 'Della Renwick',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [],
        coverGradient: ['#3C194F', '#0F0E0D'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      cast: {
        characters: [
          { id: 'narrator', name: 'Narrator', role: 'Third-person observer', color: 'narrator' },
        ],
      },
      manuscript: { wordCount: 0, format: 'plaintext' },
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
      orphanedCharacterFallbacks: {
        mayrin: {
          characterId: 'narrator',
          voiceName: 'qwen-lib-narrator-clone',
          resolution: 'unresolved',
          segments: 1,
        },
      },
    });

    const store = makeStore();
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/cast']}>
          <Routes>
            <Route path="/books/:bookId/cast" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => {
      expect(getBookStateMock).toHaveBeenCalledWith('b1', expect.any(AbortSignal));
    });

    /* The field this whole feature exists to surface — asserted against the
       real reducer's state shape, not a spy on the dispatch call, so this
       fails exactly the way the deleted-line mutation should: red when the
       dispatch is missing, green when it's there. */
    await waitFor(() => {
      expect(store.getState().cast.orphanedCharacterFallbacks).toEqual({
        mayrin: {
          characterId: 'narrator',
          voiceName: 'qwen-lib-narrator-clone',
          resolution: 'unresolved',
          segments: 1,
        },
      });
    });
  });
});

/* Pairs with docs/features/archive/91-cast-drift-consolidation.md — the multi-book
   drift modal's BOOK header must resolve titles through a saved → library
   → bookId chain so cross-book groups (book never opened this session, so
   bookMeta.saved is empty) don't fall back to the raw workspace slug. */
describe('Layout — drift modal book-title fallback (plan 91)', () => {
  function makeLibraryBook(over: Partial<LibraryBook> & Pick<LibraryBook, 'bookId' | 'title'>): LibraryBook {
    return {
      author: 'Della Renwick',
      series: 'The Hollow Tide',
      seriesPosition: 1,
      isStandalone: false,
      status: 'complete',
      chapterCount: 1,
      completedChapters: 1,
      characterCount: 1,
      voiceCount: 1,
      lastWorkedOn: 'today',
      coverGradient: ['#000', '#fff'],
      tags: [],
      ...over,
    } as LibraryBook;
  }

  function makeDriftEvent(over: Partial<DriftEvent> & Pick<DriftEvent, 'id' | 'bookId'>): DriftEvent {
    return {
      characterId: 'eliza',
      chapterId: 1,
      chapterTitle: 'Chapter 1',
      severity: 'severe',
      factor: 'voice',
      factorLabel: 'Voice',
      description: 'Voice changed.',
      autoQueueable: true,
      detected: '2026-01-01T00:00:00Z',
      suggestedAction: 'regenerate_chapter',
      snapshot: { voiceId: 'old', tone: { warmth: 40, pace: 50 }, attributes: [] },
      current: { voiceId: 'new', tone: { warmth: 40, pace: 50 }, attributes: [] },
      ...over,
    } as DriftEvent;
  }

  it('falls through bookMeta.saved → library.books → bookId for the BOOK header, scoped to the active book by default', async () => {
    const store = makeStore();
    /* Landing on a book (via openBook) fires the per-book disk hydrate
       effect for book-A-slug; this test doesn't care about
       manuscript/cast state, so resolve to "nothing persisted" rather
       than wiring up a matching manuscript hydrate like the other
       openBook-driven tests in this file do. */
    getBookStateMock.mockResolvedValue(null);

    /* Two-book seed, same series: book-A has BOTH bookMeta.saved AND
       library.books; book-B has ONLY library.books. The fallback is what
       surfaces the clean "The Ebb" title for book-B once the Series
       toggle brings it into view; before the fallback fix, book-B's
       header rendered the raw "book-B-slug" string. */
    const library: LibraryResponse = {
      authors: [
        {
          name: 'Della Renwick',
          series: [
            {
              name: 'The Hollow Tide',
              books: [
                makeLibraryBook({ bookId: 'book-A-slug', title: 'Library title — The Hollow Tide' }),
                makeLibraryBook({ bookId: 'book-B-slug', title: 'The Ebb' }),
              ],
            },
          ],
        },
      ],
    };
    store.dispatch(librarySlice.actions.hydrate(library));

    /* book-A has a saved-meta entry with a distinct title so we can
       assert saved beats library (the priority chain's first step). */
    store.dispatch(
      bookMetaActions.hydrateFromBookState({
        bookId: 'book-A-slug',
        state: { title: 'Saved title — The Hollow Tide', author: 'Della Renwick', series: 'the Hollow Tide' },
      }),
    );

    /* One drift event per book, each carrying its own bookId so the
       selector buckets them into two book entries. Each book section
       in drift-report.tsx always renders a BOOK header (PR #165), so
       both `view.bookTitle` values must resolve correctly via the
       saved → library → bookId priority chain — but only once the user
       expands scope to the series; book-A is the only book on screen by
       default (fixes the "375 chapters across 10 books" hang). */
    store.dispatch(
      revisionsActions.applyBackgroundPoll({
        bookId: 'book-A-slug',
        drift: [makeDriftEvent({ id: 'drift:book-A-slug:1:eliza:voice', bookId: 'book-A-slug' })],
      }),
    );
    store.dispatch(
      revisionsActions.applyBackgroundPoll({
        bookId: 'book-B-slug',
        drift: [makeDriftEvent({ id: 'drift:book-B-slug:1:eliza:voice', bookId: 'book-B-slug' })],
      }),
    );

    /* Land on book-A as the active book so the default "book" scope has
       something concrete to scope to. Deliberately 'confirm' (cast_pending)
       rather than 'ready' — the 'ready'-only 30s active-book poll effect
       would otherwise immediately fire pollRevisions({bookId: 'book-A-slug'})
       against the file's default empty mock and wipe the drift event this
       test just seeded via its own per-book replace semantics. */
    store.dispatch(uiActions.openBook({ id: 'book-A-slug', status: 'cast_pending' }));
    store.dispatch(uiActions.setShowDriftReport(true));

    const { findByText, queryByText, findByTestId } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    /* Default scope: only the active book (book-A) renders. Saved meta
       wins over the library entry for its title. */
    expect(await findByText('Saved title — The Hollow Tide')).toBeTruthy();
    expect(queryByText('The Ebb')).toBeNull();
    /* The library entry's "Library title — The Hollow Tide" must NOT win for
       book-A as the drift modal's BOOK section heading; the saved-meta
       short-circuit guards against a regression that flipped the priority
       order. Scoped to the heading role (not plain queryByText) because
       the top-bar breadcrumb for the now-active book-A-slug legitimately
       renders that same library title elsewhere on the page. */
    expect(
      screen.queryByRole('heading', { level: 4, name: 'Library title — The Hollow Tide' }),
    ).toBeNull();

    /* Expanding to the series brings book-B into view — its title
       resolves through library.books since it has no saved meta. */
    fireEvent.click(await findByTestId('drift-report-scope-series'));
    expect(await findByText('The Ebb')).toBeTruthy();
    /* Neither raw bookId leaks into the modal as a title. */
    expect(queryByText('book-A-slug')).toBeNull();
    expect(queryByText('book-B-slug')).toBeNull();
  });
});

describe('Layout — global TTS pills: per-character Qwen (plan 108)', () => {
  /* Renders Layout at the confirm stage (where showGlobalTtsPill is true)
     with a cast that contains a Qwen-pinned character. The TTS model-control
     pills live in the Status popover, so the test opens it (clicking the
     Status pill pins it open) and asserts a Qwen ModelControlPill (aria-label
     "Qwen <state>") renders inside it alongside the default Kokoro pill —
     proving selectEnginesInUse's per-character signal drives the pill render.
     /health is mocked unreachable so the pill resolves to "Qwen unreachable". */
  it('renders the Qwen pill when a cast character is pinned to ttsEngine="qwen"', async () => {
    getBookStateMock.mockResolvedValue({
      state: {
        bookId: 'b1',
        manuscriptId: 'mns_test',
        title: 'the Coalfall Commission',
        author: 'Della Renwick',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: false,
        chapters: [],
        coverGradient: ['#3C194F', '#0F0E0D'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      cast: {
        characters: [
          { id: 'narrator', name: 'Narrator', role: 'Observer', color: 'narrator' },
          { id: 'halloran', name: 'Captain Halloran', role: 'Captain', color: 'halloran', ttsEngine: 'qwen' },
        ],
      },
      manuscript: { wordCount: 0, format: 'plaintext' },
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
    });

    const store = makeStore();
    /* The Qwen pill rides the per-character override; the account default
       (whatever it hydrates to) drives a separate engine pill we don't
       assert on here. */
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));

    const { findByRole, findByTestId } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/cast']}>
          <Routes>
            <Route path="/books/:bookId/cast" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    /* Open the Status popover — the TTS controls live inside it.
       The Qwen pill then renders once the cast hydrates from getBookState.
       Note: a sibling "Qwen 1.7B" pill also renders (fs-55); use a strict
       name match to select only the 0.6B-Base pill here. */
    fireEvent.click(await findByTestId('status-pill'));
    const qwenPill = await findByRole('group', { name: /^Qwen\s+(ready|idle|loading|unreachable)$/i });
    expect(qwenPill).toBeTruthy();
  });
});

describe('Layout — Export status pill (fs-54)', () => {
  it('shows the Export pill with a running count when a non-terminal job exists for any book', async () => {
    const store = makeStore();
    store.dispatch(
      exportsActions.exportStarted({
        id: 'exp_1',
        bookId: 'b1',
        format: 'mp3-zip',
        destination: 'download',
        status: 'in_progress',
        filename: 'Test.zip',
        sizeBytes: null,
        progress: 0.5,
        downloadUrl: null,
        syncPath: null,
        errorReason: null,
        createdAt: '2026-01-01T00:00:00Z',
        completedAt: null,
      }),
    );

    const { findByTestId } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    fireEvent.click(await findByTestId('status-pill'));
    const pill = await findByTestId('export-pill');
    expect(pill).toHaveTextContent('Exporting');
    expect(pill).toHaveTextContent('1 running');
    expect(pill).toHaveTextContent('50%');
  });

  /* srv-96 — a cancelling export is non-terminal: the work has not stopped. */
  const exportJob = (overrides: Partial<BookExportJob>): BookExportJob => ({
    id: 'exp_1',
    bookId: 'b1',
    format: 'mp3-zip',
    destination: 'download',
    status: 'in_progress',
    filename: 'Test.zip',
    sizeBytes: null,
    progress: 0.5,
    downloadUrl: null,
    syncPath: null,
    errorReason: null,
    createdAt: '2026-01-01T00:00:00Z',
    completedAt: null,
    ...overrides,
  });

  const renderOnBooks = (store: ReturnType<typeof makeStore>) =>
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

  it('keeps the Export pill visible for a lone cancelling job and never calls it stalled', async () => {
    const store = makeStore();
    store.dispatch(exportsActions.exportStarted(exportJob({})));
    store.dispatch(exportsActions.exportUpdated(exportJob({ status: 'cancelling' })));
    const { findByTestId } = renderOnBooks(store);

    fireEvent.click(await findByTestId('status-pill'));
    const pill = await findByTestId('export-pill');
    expect(pill).toHaveTextContent('Exporting');
    expect(pill).toHaveTextContent('1 running');
    /* No in_progress job, so no average to show. */
    expect(pill).not.toHaveTextContent('%');

    /* Long past the stall threshold with no progress change: re-render with a
       fresh job object, as the next poll would. */
    const later = Date.now() + STALL_THRESHOLD_MS * 2;
    const now = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      act(() => {
        store.dispatch(exportsActions.exportUpdated(exportJob({ status: 'cancelling' })));
      });
      expect(await findByTestId('export-pill')).toHaveTextContent('Exporting');
      expect(await findByTestId('export-pill')).not.toHaveTextContent('Stalled');
    } finally {
      now.mockRestore();
    }
  });

  it('counts a cancelling job but leaves it out of the in-progress average', async () => {
    const store = makeStore();
    store.dispatch(exportsActions.exportStarted(exportJob({ id: 'exp_1', progress: 0.5 })));
    store.dispatch(
      exportsActions.exportStarted(exportJob({ id: 'exp_2', status: 'cancelling', progress: 0.9 })),
    );
    const { findByTestId } = renderOnBooks(store);

    fireEvent.click(await findByTestId('status-pill'));
    const pill = await findByTestId('export-pill');
    expect(pill).toHaveTextContent('2 running');
    expect(pill).toHaveTextContent('50%');
  });

  it('keeps the Export pill visible via the linger union after the job goes done', async () => {
    const store = makeStore();
    store.dispatch(
      exportsActions.exportLingerSet({ bookId: 'b1', state: 'done' }),
    );

    const { findByTestId } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    fireEvent.click(await findByTestId('status-pill'));
    const pill = await findByTestId('export-pill');
    expect(pill).toHaveTextContent('Export done');
  });

  it('shows no Export pill in the popover when there are no jobs and no linger entry', async () => {
    /* Pin the default engine deterministically (same precedent as "Layout —
       default-engine TTS pill reachable without an open book") so the
       Status pill is guaranteed present regardless of account-hydration
       timing — this test asserts on the Export section specifically, not
       on whether the Status pill itself renders (that's a pre-existing,
       unrelated concern). */
    const store = makeStore();
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('kokoro-v1'));

    const { findByTestId } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    fireEvent.click(await findByTestId('status-pill'));
    expect(screen.queryByTestId('export-pill')).toBeNull();
    expect(await findByTestId('status-popover-export')).toHaveTextContent('Nothing exporting.');
  });
});

describe('Layout — Design status pill percent excludes failures (issue: "0/16 · 94%")', () => {
  it('does not inflate percent when every processed character has failed', async () => {
    const store = makeStore();
    store.dispatch(
      castDesignSlice.actions.begin({
        bookId: 'b1',
        total: 16,
        currentName: 'Narrator',
        lastTickAt: Date.parse('2026-01-01T00:00:00Z'),
      }),
    );
    for (let i = 0; i < 15; i += 1) {
      store.dispatch(
        castDesignSlice.actions.charFailed({
          bookId: 'b1',
          characterId: `char_${i}`,
          name: `Char ${i}`,
          error: 'GPU is out of memory — likely another job is using it.',
          lastTickAt: Date.parse('2026-01-01T00:00:00Z'),
        }),
      );
    }

    const { findByTestId } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    fireEvent.click(await findByTestId('status-pill'));
    const pill = await findByTestId('design-pill');
    expect(pill).toHaveTextContent('0/16');
    expect(pill).toHaveTextContent('15 failed');
    /* The bug: this used to read "94%" (15 failures / 16 counted as
       "progress"). Failures no longer count toward percent. */
    expect(pill).not.toHaveTextContent('94%');
    expect(pill).toHaveTextContent('0%');
  });
});

describe('Layout — default-engine TTS pill reachable without an open book', () => {
  /* The default/primary engine's Load/Stop pill must be reachable on book-less
     views (Books home) so the model can be pre-loaded right after launch. The
     per-character Qwen pill, by contrast, stays gated behind an open book. */
  it('shows the default Kokoro pill in the Status popover on the Books view (no book open)', async () => {
    const store = makeStore();
    /* Pin the default engine deterministically (the account slice seeds this,
       but make the test independent of hydration). Stay on the initial
       'books' stage — no openBook dispatch. */
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('kokoro-v1'));

    const { findByTestId, findByRole, queryByText } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    /* The Status pill renders even with no book in scope because a default
       TTS control is now available; open it to reach the TTS section. */
    fireEvent.click(await findByTestId('status-pill'));
    expect(await findByRole('group', { name: /^Kokoro / })).toBeTruthy();
    /* The dead-end fallback must NOT render — the control is reachable. */
    expect(queryByText(/TTS controls appear once a manuscript is open/i)).toBeNull();
  });

  it('keeps the per-character Qwen pill gated behind an open book', async () => {
    const store = makeStore();
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('kokoro-v1'));
    /* A Qwen-pinned character exists in the cast slice, but we're on the
       book-less 'books' stage — the Qwen pill (a per-character signal) must
       stay hidden while the default Kokoro pill still shows. */
    store.dispatch(
      castSlice.actions.setCharacters([
        { id: 'narrator', name: 'Narrator', role: 'Observer', color: 'narrator' },
        { id: 'halloran', name: 'Halloran', role: 'Captain', color: 'halloran', ttsEngine: 'qwen' },
      ] as never),
    );

    const { findByTestId, findByRole, queryByRole } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    fireEvent.click(await findByTestId('status-pill'));
    expect(await findByRole('group', { name: /^Kokoro / })).toBeTruthy();
    expect(queryByRole('group', { name: /^Qwen / })).toBeNull();
  });
});

describe('Layout — suppresses the TTS pill Retry only for an actionable sidecar diagnosis', () => {
  /* Task 15 code-review finding: the `suppressUnreachableSidecarAction`
     branch in layout.tsx (`cause !== 'unreachable-transient'`) had zero
     test coverage anywhere — ModelControlPill.test.tsx only pins the
     generic prop mechanically, and status-popover.test.tsx's own
     "suppression" test explicitly punts verification here. These two
     cases exercise the real caller-side decision: a specific, actionable
     sidecar cause (e.g. venv-missing) hides the Kokoro pill's Retry
     button (its own Status-popover diagnosis block is the affordance
     instead); a merely-transient "still booting" cause leaves Retry as
     the only affordance, so it must stay visible. getSidecarHealth
     (mocked at the top of this file) always resolves 'unreachable', which
     is the precondition for Retry to even be a question — see
     ModelControlPill's `hideButton = state === 'unreachable' &&
     suppressUnreachableAction`. */
  const DIAGNOSIS_MESSAGE = 'sidecar test diagnosis message';

  function readinessWithSidecarCause(cause: 'venv-missing' | 'unreachable-transient') {
    /* `ready: true` here is a deliberate test-fixture simplification: the
       real server computes `ready` as AND-of-all-blockers (a genuine sidecar
       fail would also flip this false and redirect to /setup — a separate,
       already-covered concern). Forcing it true keeps this test isolated to
       the Retry-suppression branch under test, without the redirect
       side-effect unmounting Layout (this test's <Routes> only declares
       "/"). */
    return {
      ready: true,
      completedAt: '2026-06-12T00:00:00.000Z',
      blockers: {
        sidecar: { status: 'fail' as const, cause, message: DIAGNOSIS_MESSAGE, remediation: 'x' },
        ffmpeg: { status: 'pass' as const, cause: 'pass' as const, message: '', remediation: '' },
        tts: { status: 'pass' as const, cause: 'pass' as const, message: '', remediation: '' },
        analyzer: { status: 'pass' as const, cause: 'pass' as const, message: '', remediation: '' },
      },
      info: { gpu: 'cuda · 1.2 / 8.0 GB reserved' },
    };
  }

  async function renderWithSidecarCause(cause: 'venv-missing' | 'unreachable-transient') {
    /* Two api.getSetupReadiness() call sites fire on a Layout mount —
       Layout's own boot-splash probe (layout.tsx) and useSetupDiagnosis's
       fetchNow (use-setup-diagnosis.ts) — so queue the override for both;
       any later test's calls fall back to the mock factory's default
       (all-pass) resolution once this queue drains. */
    vi.mocked(api.getSetupReadiness).mockResolvedValueOnce(readinessWithSidecarCause(cause) as never);
    vi.mocked(api.getSetupReadiness).mockResolvedValueOnce(readinessWithSidecarCause(cause) as never);

    const store = makeStore();
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('kokoro-v1'));

    const { findByTestId, findByRole, findByText } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    fireEvent.click(await findByTestId('status-pill'));
    const kokoroPill = await findByRole('group', { name: /^Kokoro / });
    /* Pin the precondition: the pill must actually be in the 'unreachable'
       state (driven by the top-of-file getSidecarHealth mock) before the
       Retry-button assertion below means anything. */
    await waitFor(() => {
      expect(kokoroPill.getAttribute('aria-label')).toMatch(/unreachable/i);
    });
    /* Also wait for the sidecar DiagnosisBlock's own message to have
       rendered — proof that `setupReadiness` (the async getSetupReadiness
       resolution, a separate race from the sidecar-health poll above) has
       landed before asserting on the Retry button either way. Without this,
       the "keeps Retry visible" case could pass for the wrong reason (the
       assertion running before readiness resolves, when suppression is
       still false by default regardless of cause). */
    await findByText(DIAGNOSIS_MESSAGE);
    return kokoroPill;
  }

  it('hides the Kokoro pill Retry button when the sidecar diagnosis has an actionable cause', async () => {
    const kokoroPill = await renderWithSidecarCause('venv-missing');
    await waitFor(() => {
      expect(within(kokoroPill).queryByRole('button', { name: /retry/i })).toBeNull();
    });
  });

  it('keeps the Kokoro pill Retry button visible when the sidecar diagnosis is merely transient', async () => {
    const kokoroPill = await renderWithSidecarCause('unreachable-transient');
    expect(within(kokoroPill).queryByRole('button', { name: /retry/i })).not.toBeNull();
  });
});

describe('Layout — voices re-hydrate as generation renders chapters', () => {
  /* Regression: a bespoke Qwen voice's `generated` flag (cast Status column:
     "Designed" vs "Generated") is derived server-side from rendered segments.
     The voice library only re-hydrated on book/engine/stage change, so a voice
     generated while the user sat on the cast view stayed "Designed" until they
     navigated away and back. The hydrate effect now also keys off the
     completed-chapter count across active streams, so each rendered chapter
     re-fetches the library. */
  it('re-fetches getVoices when an active stream advances its done count', async () => {
    getBookStateMock.mockResolvedValue({
      state: {
        bookId: 'b1',
        manuscriptId: 'mns_test',
        title: 'the Coalfall Commission',
        author: 'Della Renwick',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [],
        coverGradient: ['#3C194F', '#0F0E0D'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      cast: { characters: [] },
      manuscript: { wordCount: 0, format: 'plaintext' },
      manuscriptEdits: null,
      revisions: null,
    });

    const store = makeStore();
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/cast']}>
          <Routes>
            <Route path="/books/:bookId/cast" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    const getVoices = vi.mocked(api.getVoices);
    await waitFor(() => expect(getVoices).toHaveBeenCalled());
    const callsAfterMount = getVoices.mock.calls.length;

    /* A chapter finished rendering for this book — the stream's done count
       climbs from 0 to 1. */
    act(() => {
      store.dispatch(
        chaptersSlice.actions.setActiveStream({
          streamKey: 'b1::1',
          bookId: 'b1',
          chapterId: 1,
          modelKey: 'qwen3-tts-0.6b',
          done: 1,
          total: 5,
          inProgress: 1,
          lastTickAt: null,
          halted: false,
        }),
      );
    });

    await waitFor(() => {
      expect(getVoices.mock.calls.length).toBeGreaterThan(callsAfterMount);
    });

    /* A second chapter completes — done climbs to 2, refetching again so the
       table keeps pace with generation. */
    const callsAfterFirstChapter = getVoices.mock.calls.length;
    act(() => {
      store.dispatch(
        chaptersSlice.actions.updateActiveStreamProgress({ streamKey: 'b1::1', done: 2 }),
      );
    });
    await waitFor(() => {
      expect(getVoices.mock.calls.length).toBeGreaterThan(callsAfterFirstChapter);
    });
  });

  /* #5269 — the real seam for the pin overlay: the effect must stamp each GET
     when it is ISSUED, so one issued before the click and answered after the
     PUT settled cannot revert the pin. */
  it('keeps a pin when a GET issued before the click is answered after the PUT settled', async () => {
    getBookStateMock.mockResolvedValue(bookStateFor('b1', null));
    const v1 = {
      id: 'v1',
      character: 'Eliza',
      bookTitle: 'Book b1',
      bookId: 'b1',
      attributes: [],
      gradient: ['#111111', '#222222'],
      usedIn: 1,
      source: 'library',
      ttsVoice: { provider: 'coqui', name: 'v1', description: '' },
    } as unknown as Voice;
    const unpinned = (extra: Voice[] = []) =>
      ({ voices: [{ ...v1 }, ...extra], dropped: [] }) as never;
    const getVoices = vi.mocked(api.getVoices);
    getVoices.mockImplementation(async () => unpinned());
    try {
      const store = makeStore();
      store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));
      render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/books/b1/cast']}>
            <Routes>
              <Route path="/books/:bookId/cast" element={<Layout />} />
            </Routes>
          </MemoryRouter>
        </Provider>,
      );
      const ids = () => store.getState().voices.voices.map((v) => v.id);
      const pin = () => store.getState().voices.voices.find((v) => v.id === 'v1')?.pinned;
      await waitFor(() => expect(ids()).toContain('v1'));

      let answer!: () => void;
      const held = new Promise<never>((resolve) => {
        /* `late` marks the held response so its application is observable. */
        answer = () => resolve(unpinned([{ ...v1, id: 'late' }]));
      });
      getVoices.mockImplementation(() => held);
      const callsBefore = getVoices.mock.calls.length;
      act(() => {
        store.dispatch(
          chaptersSlice.actions.setActiveStream({
            streamKey: 'b1::1',
            bookId: 'b1',
            chapterId: 1,
            modelKey: 'qwen3-tts-0.6b',
            done: 1,
            total: 5,
            inProgress: 1,
            lastTickAt: null,
            halted: false,
          }),
        );
      });
      await waitFor(() => expect(getVoices.mock.calls.length).toBeGreaterThan(callsBefore));

      await act(async () => {
        await (store.dispatch as unknown as (a: unknown) => Promise<void>)(
          setVoicePinned('v1', true),
        );
      });
      expect(store.getState().voices.pendingPins.v1?.settledAt).toEqual(expect.any(Number));

      await act(async () => answer());
      await waitFor(() => expect(ids()).toContain('late'));
      expect(pin()).toBe(true);

      /* A GET issued after the settle is authoritative again. */
      getVoices.mockImplementation(async () => unpinned());
      act(() => {
        store.dispatch(
          chaptersSlice.actions.updateActiveStreamProgress({ streamKey: 'b1::1', done: 2 }),
        );
      });
      await waitFor(() => expect(ids()).not.toContain('late'));
      expect(pin()).toBeUndefined();
      expect(store.getState().voices.pendingPins).toEqual({});
    } finally {
      getVoices.mockImplementation(async () => ({ voices: [], dropped: [] }) as never);
    }
  });
});

/* Task 4 (fs-15 / #952) — auto-finish dispatch+POST on reaching the final
   listenable chapter.
   "Final listenable" = last chapter with !excluded && state==='done' && parsedDuration>0.
   When Layout passes onCrossedFinish to MiniPlayer and the currently-loaded
   chapter IS that final chapter, it must:
     1. dispatch(continueListeningSlice.dismiss(bookId))   → dismissedIds grows
     2. call api.setShelfStatus(bookId, {finished:true})   → POST fires once
   When the chapter is NOT the final listenable chapter, NEITHER should happen. */
describe('Layout — auto-finish on reaching the final listenable chapter (Task 4 / fs-15)', () => {
  /* A chapter shape satisfying the "done + duration > 0 + !excluded" predicate. */
  function doneChapter(id: number, durationStr: string, over?: Partial<Chapter>): Chapter {
    return {
      id,
      title: `Chapter ${id}`,
      duration: durationStr,
      state: 'done',
      progress: 1,
      characters: {},
      ...over,
    } as Chapter;
  }

  /* A minimal BookStateResponse so Layout's per-book hydration resolves cleanly. */
  function bookStatePayload(chapters: Chapter[]) {
    return {
      state: {
        bookId: 'b1',
        manuscriptId: 'mns1',
        title: 'Test Book',
        author: 'Author',
        series: null,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters,
        coverGradient: ['#000', '#fff'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      cast: { characters: [] },
      manuscript: { wordCount: 0, format: 'plaintext' },
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
    };
  }

  async function fireAudioEvents(audioEl: HTMLAudioElement, currentTimeSec: number, durationSec: number) {
    /* Seed the native duration so onLoadedMetadata and onTimeUpdate both see it. */
    Object.defineProperty(audioEl, 'duration', { configurable: true, value: durationSec });
    /* Fire loadedmetadata first so MiniPlayer's handler sets audio.durationSec. */
    await act(async () => {
      audioEl.dispatchEvent(new Event('loadedmetadata'));
    });
    /* Now seed currentTime and fire timeupdate — the finish-tail check
       reads e.currentTarget.duration (= durationSec) and e.currentTarget.currentTime (= currentTimeSec). */
    Object.defineProperty(audioEl, 'currentTime', { configurable: true, writable: true, value: currentTimeSec });
    await act(async () => {
      audioEl.dispatchEvent(new Event('timeupdate'));
    });
  }

  beforeEach(() => {
    HTMLMediaElement.prototype.load = vi.fn();
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    vi.mocked(api.setShelfStatus).mockReset();
    vi.mocked(api.setShelfStatus).mockResolvedValue({
      chapterId: 1,
      currentSec: 0,
      updatedAt: new Date().toISOString(),
    } as never);
    vi.mocked(api.getChapterAudio).mockResolvedValue({
      url: '/api/books/b1/chapters/1/audio.mp3',
      durationSec: 600,
      peaks: [],
      sampleRate: 44100,
      segments: [],
    } as never);
  });

  it('dispatches dismiss and calls setShelfStatus({finished:true}) when the FINAL listenable chapter enters its tail', async () => {
    /* Two done chapters; chapter 2 is the final listenable. */
    const chapters = [doneChapter(1, '10:00'), doneChapter(2, '10:00')];

    /* Stub getBookState to return a payload whose completedSlugs marks both
       chapters done. The slug format mirrors what the server generates:
       `${id-padded}-${slugified-title}`. hydrateFromBookState checks
       completedSlugs against c.slug on the raw chapter object. */
    getBookStateMock.mockResolvedValue({
      ...bookStatePayload(chapters),
      completedSlugs: ['01-chapter-1', '02-chapter-2'],
      state: {
        ...bookStatePayload(chapters).state,
        chapters: chapters.map((c) => ({
          id: c.id,
          title: c.title,
          slug: c.id === 1 ? '01-chapter-1' : '02-chapter-2',
          duration: c.duration,
          generationState: 'done',
        })),
      },
    });

    const store = makeStore();
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_confirmed' }));

    const { container } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/listen']}>
          <Routes>
            <Route path="/books/:bookId/listen" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    /* Wait for chapters to hydrate from getBookState and both become 'done'. */
    await waitFor(() => {
      const chs = store.getState().chapters.chapters;
      expect(chs.length).toBe(2);
      expect(chs.every((c) => c.state === 'done')).toBe(true);
    });

    /* Set the current track to the FINAL chapter (id=2) AFTER hydration. */
    act(() => {
      store.dispatch(uiActions.setCurrentTrack(2));
    });

    /* MiniPlayer should now render and its <audio> element should be in the DOM. */
    let audioElOrNull: HTMLAudioElement | null = null;
    await waitFor(() => {
      audioElOrNull = container.querySelector('audio');
      expect(audioElOrNull).not.toBeNull();
    });
    const audioEl = audioElOrNull!;

    /* Fire a timeUpdate with remaining <= 10 s (591 out of 600). */
    await fireAudioEvents(audioEl, 591, 600);

    await waitFor(() => {
      expect(vi.mocked(api.setShelfStatus)).toHaveBeenCalledWith('b1', { finished: true });
    });

    /* dismiss also landed in the slice. */
    expect(store.getState().continueListening.dismissedIds).toContain('b1');
  });

  it('does NOT dispatch dismiss or call setShelfStatus on a NON-final chapter', async () => {
    const chapters = [doneChapter(1, '10:00'), doneChapter(2, '10:00')];

    getBookStateMock.mockResolvedValue({
      ...bookStatePayload(chapters),
      completedSlugs: ['01-chapter-1', '02-chapter-2'],
      state: {
        ...bookStatePayload(chapters).state,
        chapters: chapters.map((c) => ({
          id: c.id,
          title: c.title,
          slug: c.id === 1 ? '01-chapter-1' : '02-chapter-2',
          duration: c.duration,
          generationState: 'done',
        })),
      },
    });

    const store = makeStore();
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_confirmed' }));

    const { container } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/listen']}>
          <Routes>
            <Route path="/books/:bookId/listen" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => {
      const chs = store.getState().chapters.chapters;
      expect(chs.length).toBe(2);
      expect(chs.every((c) => c.state === 'done')).toBe(true);
    });

    /* Set current track to chapter 1 — NOT the final listenable (chapter 2 is). */
    act(() => {
      store.dispatch(uiActions.setCurrentTrack(1));
    });

    let audioElOrNull2: HTMLAudioElement | null = null;
    await waitFor(() => {
      audioElOrNull2 = container.querySelector('audio');
      expect(audioElOrNull2).not.toBeNull();
    });
    const audioEl2 = audioElOrNull2!;

    await fireAudioEvents(audioEl2, 591, 600);

    /* Nothing should fire for a non-final chapter. */
    await new Promise((r) => setTimeout(r, 50));
    expect(vi.mocked(api.setShelfStatus)).not.toHaveBeenCalled();
    expect(store.getState().continueListening.dismissedIds).not.toContain('b1');
  });
});

/* #3507 — a skipped no-text chapter has no audio, so the mini player's
   previous / next (and auto-advance, which calls next) pass over it. */
describe('Layout — mini player previous / next pass over a skipped no-text chapter (#3507)', () => {
  beforeEach(() => {
    HTMLMediaElement.prototype.load = vi.fn();
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
  });

  /* Real hydrate: a `noTextChapterIds` entry with no audio on disk becomes a
     done + skippedNoText row. Every other chapter has audio. */
  async function renderAtTrack(ids: number[], noTextChapterIds: number[], currentTrack: number) {
    const slug = (id: number) => `0${id}-chapter-${id}`;
    const base = bookStateFor('b1', null);
    getBookStateMock.mockResolvedValue({
      ...base,
      state: {
        ...base.state,
        chapters: ids.map((id) => ({
          id,
          title: `Chapter ${id}`,
          slug: slug(id),
          duration: noTextChapterIds.includes(id) ? undefined : '10:00',
        })),
      },
      completedSlugs: ids.filter((id) => !noTextChapterIds.includes(id)).map(slug),
      analysis: { noTextChapterIds },
    });
    const store = makeStore();
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_confirmed' }));
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/listen']}>
          <Routes>
            <Route path="/books/:bookId/listen" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    await waitFor(() => expect(store.getState().chapters.chapters).toHaveLength(ids.length));
    expect(
      store
        .getState()
        .chapters.chapters.filter((c) => c.skippedNoText)
        .map((c) => c.id),
    ).toEqual(noTextChapterIds);
    act(() => {
      store.dispatch(uiActions.setCurrentTrack(currentTrack));
    });
    await screen.findByRole('button', { name: 'Next chapter' });
    return store;
  }

  const next = () => screen.getByRole('button', { name: 'Next chapter' });
  const previous = () => screen.getByRole('button', { name: 'Previous chapter' });

  it('(d) next from chapter 1 goes to chapter 3, and previous goes back to 1', async () => {
    const store = await renderAtTrack([1, 2, 3], [2], 1);

    fireEvent.click(next());
    expect(store.getState().ui.currentTrack).toBe(3);

    fireEvent.click(previous());
    expect(store.getState().ui.currentTrack).toBe(1);
  });

  it('(e) next is unavailable when only a skipped chapter follows', async () => {
    const store = await renderAtTrack([1, 2, 3], [3], 2);

    expect(next()).toBeDisabled();
    expect(previous()).toBeEnabled();
    fireEvent.click(next());
    expect(store.getState().ui.currentTrack).toBe(2);
  });

  it('previous is unavailable when only a skipped chapter precedes', async () => {
    await renderAtTrack([1, 2, 3], [1], 2);

    expect(previous()).toBeDisabled();
    expect(next()).toBeEnabled();
  });
});

/* fe-47 — the tier modal's 1.7B guard used to carry its OWN inline
   "has a designed voice" check (`hasDesignedVoice`/`eligibleQwenMembers` in
   layout.tsx), a third parallel definition alongside the cast view's
   `needsVoiceIds` and fe-46's `selectUndesignedQwenCharacters`. This pins that
   the modal's eligibility now derives from that same shared selector: for a
   mixed cast (some designed, some not), the characters the modal actually
   applies the 1.7B pin to are exactly the complement of what
   `selectUndesignedQwenCharacters` reports as undesigned, and
   `selectVoiceReadinessGateShouldFire` agrees the cast isn't fully designed. */
describe('Layout — tier-modal 1.7B eligibility converges on the shared voice-readiness selector (fe-47)', () => {
  const mixedCast: Character[] = [
    { id: 'narrator', name: 'Narrator', role: 'Observer', color: 'narrator', lines: 0 } as Character,
    {
      id: 'overrideDesigned',
      name: 'Odessa',
      role: 'Lead',
      color: 'lead',
      lines: 10,
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'odessa-v1' } },
    } as Character,
    {
      id: 'linkedDesigned',
      name: 'Linh',
      role: 'Support',
      color: 'support',
      lines: 8,
      ttsEngine: 'qwen',
      voiceId: 'vid-linh',
      matchedFrom: { bookId: 'b0', characterId: 'linh-prior' },
    } as Character,
    {
      id: 'undesigned',
      name: 'Uma',
      role: 'Rival',
      color: 'rival',
      lines: 5,
      ttsEngine: 'qwen',
    } as Character,
  ];

  const libraryVoices: Voice[] = [
    {
      id: 'vid-linh',
      name: 'Linh',
      gradient: ['#111111', '#222222'],
      ttsVoice: { provider: 'qwen', name: 'linh-v1' },
      overrideTtsVoices: { qwen: { name: 'linh-v1' } },
    } as unknown as Voice,
  ];

  afterEach(() => {
    /* This describe block overrides three mocks shared with the rest of the
       file — restore their defaults so later tests aren't affected. */
    vi.mocked(api.getVoices).mockResolvedValue({ voices: [], dropped: [] } as never);
    vi.mocked(api.setCastTier).mockReset();
    vi.mocked(api.setCastTier).mockResolvedValue({ updated: 0 });
    vi.mocked(api.getSidecarHealth).mockResolvedValue({ status: 'unreachable', url: '(test)' });
  });

  it('pins the tier onto exactly the characters the shared selector marks as designed', async () => {
    /* This test clicks the 1.7B tier row (#1841 gates it on installed
       weights) — report the base as installed so the click isn't a no-op. */
    vi.mocked(api.getSidecarHealth).mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      qwenBase17WeightsPresent: true,
    });

    getBookStateMock.mockResolvedValue({
      state: {
        bookId: 'b1',
        manuscriptId: 'mns_test',
        title: 'the Coalfall Commission',
        author: 'Della Renwick',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: false,
        chapters: [],
        coverGradient: ['#3C194F', '#0F0E0D'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      cast: { characters: mixedCast },
      manuscript: { wordCount: 0, format: 'plaintext' },
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
    });
    vi.mocked(api.getVoices).mockResolvedValue({ voices: libraryVoices, dropped: [] } as never);
    vi.mocked(api.setCastTier).mockResolvedValue({ updated: 1 });

    const store = makeStore();
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'complete' }));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => {
      expect(store.getState().cast.characters.map((c) => c.id)).toContain('undesigned');
      expect(store.getState().voices.voices.map((v) => v.id)).toContain('vid-linh');
    });

    /* The shared selector's verdict: only 'undesigned' lacks a designed
       Qwen voice, and the readiness gate agrees the cast isn't fully ready. */
    const state = store.getState() as unknown as RootState;
    const undesigned = selectUndesignedQwenCharacters(state, 'b1');
    expect(undesigned.map((c) => c.id)).toEqual(['undesigned']);
    expect(selectVoiceReadinessGateShouldFire(state, 'b1')).toBe(true);

    act(() => {
      store.dispatch(uiActions.openStartGenPrompt());
    });

    fireEvent.click(await screen.findByTestId('start-gen-tier-qwen3-tts-1.7b'));
    fireEvent.click(screen.getByRole('button', { name: /Start generating/i }));

    /* No refusal toast — at least one Qwen member is eligible. */
    expect(screen.queryByText(/No Qwen voice has been designed yet/i)).toBeNull();

    /* Exactly the two DESIGNED members get the 1.7B pin — via their own id
       (no voiceId) or their linked voiceId — matching the selector's verdict
       above 1:1. The undesigned member is excluded. */
    await waitFor(() => expect(vi.mocked(api.setCastTier)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.setCastTier)).toHaveBeenCalledWith(
      'b1',
      'overrideDesigned',
      'qwen3-tts-1.7b',
    );
    expect(vi.mocked(api.setCastTier)).toHaveBeenCalledWith('b1', 'vid-linh', 'qwen3-tts-1.7b');
    expect(vi.mocked(api.setCastTier)).not.toHaveBeenCalledWith(
      'b1',
      'undesigned',
      'qwen3-tts-1.7b',
    );
  });

  it('plan 291 I1: a pin made while the cast is read-only mirrors the route result without a "wasn\'t saved" toast', async () => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      qwenBase17WeightsPresent: true,
    });
    getBookStateMock.mockResolvedValue({
      state: {
        bookId: 'b1',
        manuscriptId: 'mns_test',
        title: 'the Coalfall Commission',
        author: 'Della Renwick',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: false,
        chapters: [],
        coverGradient: ['#3C194F', '#0F0E0D'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      cast: { characters: mixedCast },
      manuscript: { wordCount: 0, format: 'plaintext' },
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
    });
    vi.mocked(api.getVoices).mockResolvedValue({ voices: libraryVoices, dropped: [] } as never);
    vi.mocked(api.setCastTier).mockResolvedValue({ updated: 1 });

    const store = makeStore([persistenceMiddleware]);
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'complete' }));
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'b1' }));
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    await waitFor(() => {
      expect(store.getState().cast.characters.map((c) => c.id)).toContain('undesigned');
      expect(store.getState().voices.voices.map((v) => v.id)).toContain('vid-linh');
    });
    act(() => {
      store.dispatch(uiActions.openStartGenPrompt());
    });
    fireEvent.click(await screen.findByTestId('start-gen-tier-qwen3-tts-1.7b'));
    fireEvent.click(screen.getByRole('button', { name: /Start generating/i }));
    await waitFor(() => expect(vi.mocked(api.setCastTier)).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        store.getState().cast.characters.filter((c) => c.ttsModelKey === 'qwen3-tts-1.7b').length,
      ).toBe(2),
    );
    expect(
      store.getState().notifications.toasts.filter((t) => /Re-analysis running/.test(t.message)),
    ).toEqual([]);
  });
});

describe('Layout — analysis sub-stage runtime fields forward to the Status pill/popover (Task 11)', () => {
  /* Task 2 taught selectAnalysisSubstage to return model/engine/
     activityState/activitySince/fallbackActive; Task 10 taught the popover's
     SubstageRow to render them. This test pins the missing link: Layout must
     actually forward those five fields from the selector into both the
     summarizeStatus() input (compact-pill tone) and the StatusPopover prop
     (popover detail) — otherwise they're silently undefined at runtime even
     though every type along the chain compiles. */
  it('carries model/engine/activityState/fallbackActive from the prosody stream through to the compact pill tone and popover detail', async () => {
    const store = makeStore();
    store.dispatch(
      prosodySlice.actions.setActive({ bookId: 'b1', progress: 0.3, label: 'Detecting emotions' }),
    );
    store.dispatch(
      prosodySlice.actions.updateProgress({
        bookId: 'b1',
        progress: 0.3,
        model: 'gemma-4-31b-it',
        engine: 'gemini',
        activityState: 'streaming',
        fallbackActive: true,
        fallbackReason: 'Ollama unreachable (qwen3.5:4b) — switched to Gemini (gemini-3.5-flash-lite)',
        now: Date.now(),
      }),
    );

    const { findByTestId } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    /* Compact pill: fallbackActive alone (independent of activityState)
       must flip the tone amber — proves summarizeStatus() received
       fallbackActive via layout.tsx's StatusInput.analysisSubstage object. */
    const pill = await findByTestId('status-pill');
    expect(pill).toHaveAttribute('data-status-tone', 'amber');

    /* Popover: model/engine/fallbackActive must reach StatusPopoverProps —
       proves layout.tsx's StatusDetail.analysisSubstage object carries them
       (not just percent/label/chapterIndex/totalChapters/estRemainingMs). */
    fireEvent.click(pill);
    expect(await findByTestId('substage-engine-model')).toHaveTextContent(/^Gemini ·/);
    expect(await findByTestId('substage-fallback-note')).toHaveTextContent(
      'Ollama unreachable (qwen3.5:4b) — switched to Gemini (gemini-3.5-flash-lite)',
    );
  });
});

describe('Layout — analysis pill state derivation for needs-action (#3203)', () => {
  /* When an analysis halts with a non-failure code (cast_incomplete /
     stage1_shrink_refused), the analysis pill's state should be
     'needs-action', not 'halted'. This test drives a real analysisStream
     snapshot through Layout's pill-state derivation logic and asserts the
     correct state by checking the compact Status pill that reflects that state. */
  it('derives pillState as needs-action when runState is halted with cast_incomplete', async () => {
    const store = makeStore();
    store.dispatch(
      analysisSlice.actions.setActiveStream({
        bookId: 'b1',
        manuscriptId: 'mns_b1',
        state: 'halted',
        haltCode: 'cast_incomplete',
        haltReason: 'cast is incomplete',
        phaseId: 0,
        phaseLabel: 'Detecting characters',
        phaseProgress: 0.5,
        lastTickAt: Date.now(),
        remainingMs: null,
      }),
    );

    const { findByTestId } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    /* The Status pill should have aria-label containing 'Needs action',
       proving the pill's state was derived as 'needs-action' by the
       layout logic (not 'halted'). */
    const pill = await findByTestId('status-pill');
    expect(pill.getAttribute('aria-label')).toMatch(/needs action/i);
  });

  it('derives pillState as needs-action when runState is halted with stage1_shrink_refused', async () => {
    const store = makeStore();
    store.dispatch(
      analysisSlice.actions.setActiveStream({
        bookId: 'b1',
        manuscriptId: 'mns_b1',
        state: 'halted',
        haltCode: 'stage1_shrink_refused',
        haltReason: 'cast shrunk from 10 → 2',
        phaseId: 1,
        phaseLabel: 'Attributing lines',
        phaseProgress: 0.3,
        lastTickAt: Date.now(),
        remainingMs: null,
      }),
    );

    const { findByTestId } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    const pill = await findByTestId('status-pill');
    expect(pill.getAttribute('aria-label')).toMatch(/needs action/i);
  });
});

describe('Layout — resident-model Stop control in the global TTS notice banner (Task 10 / #1839)', () => {
  /* Kokoro is eagerly resident (PRELOAD_KOKORO). Before this task, its Stop
     control was reachable only via the Status popover (residency-gated, but
     hidden behind a click). That's exactly the moment
     a voice preview fails for capacity (Task 9's NoCapacityError names the
     model but has nothing to point the user at without this). The banner now
     renders a Stop control per resident engine, gated on
     ttsLifecycle.<engine>.state === 'ready' rather than enginesInUse — and
     unlike the pre-existing Status-popover pill (also residency-gated, but
     hidden until the user clicks the Status pill), this one is visible
     without any extra click. */
  it('offers a Stop control for a resident voice model outside the generation view', async () => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      kokoroLoaded: true,
    });
    vi.mocked(api.unloadSidecar).mockClear();

    render(
      <Provider store={makeStore()}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    /* Found WITHOUT opening the Status popover (no click on status-pill) —
       that's the point: reachable directly, not behind a popover click. */
    const kokoroGroup = await screen.findByRole('group', { name: /^Kokoro ready$/i });
    fireEvent.click(within(kokoroGroup).getByRole('button', { name: /stop/i }));

    await waitFor(() => {
      expect(vi.mocked(api.unloadSidecar)).toHaveBeenCalledWith({ engine: 'kokoro' });
    });
  });

  it('shows no Stop control when nothing is resident', async () => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      kokoroLoaded: false,
    });

    const { findByTestId } = render(
      <Provider store={makeStore()}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    /* Settle the async health probe by opening the Status popover and
       confirming Kokoro resolved to 'idle' (its own pill's action there is
       "Load", not "Stop") — proves the negative assertion below isn't just
       a pre-hydration race. The default engine (kokoro-v1) keeps that pill
       reachable on this book-less view regardless of residency — a
       pre-existing, separate affordance from the banner control under test. */
    fireEvent.click(await findByTestId('status-pill'));
    await screen.findByRole('group', { name: /^Kokoro idle$/i });

    /* No Stop control anywhere on the page — neither the popover's own idle
       pill nor the new banner control, which only renders a Stop affordance
       when a resident engine's state is 'ready'. */
    expect(screen.queryByRole('button', { name: /^stop/i })).toBeNull();
  });
});

describe('Layout — analyzer catalog loads at boot so endpoint labels resolve (#3570)', () => {
  it('fills account.analyzerCatalog without Settings being opened, so modelLabel shows the endpoint name', async () => {
    const catalog = {
      groups: [{ kind: 'endpoint', id: 'lab', label: 'Lab server', status: 'ok', models: [] }],
    } as unknown as AnalyzerCatalog;
    getAnalyzerModelsMock.mockResolvedValue(catalog);
    const store = makeStore();
    expect(store.getState().account.analyzerCatalog).toBeNull();

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => expect(store.getState().account.analyzerCatalog).not.toBeNull());
    expect(modelLabel('openai:lab::qwen3-30b', store.getState().account.analyzerCatalog)).toBe('Lab server · qwen3-30b');
  });
});

describe('Layout — duplicate-bookId repair banner (#3713)', () => {
  it('mounts the DuplicateBookRepairBanner', async () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    expect(await screen.findByTestId('duplicate-book-repair-banner-mount')).toBeInTheDocument();
  });

  it('mounts the KokoroCpuBanner (#6170)', async () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    expect(await screen.findByTestId('kokoro-cpu-banner-mount')).toBeInTheDocument();
  });

  it('mounts the RepairReloadBlocked notice (the reload-loop fallback)', async () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    expect(await screen.findByTestId('repair-reload-blocked-mount')).toBeInTheDocument();
  });
});

describe('Layout — settings-corruption banner (#3175 layer 3)', () => {
  it('renders the settings-corrupt alert when account.corruptSettingsFile is true', async () => {
    const store = makeStore();
    store.dispatch({ type: 'account/fetch/fulfilled', payload: { corruptSettingsFile: true } });

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    expect(await screen.findByText(/unreadable and has been reset to defaults/i)).toBeInTheDocument();
  });

  it('renders no alert when account.corruptSettingsFile is false', async () => {
    const store = makeStore();

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    await waitFor(() => {
      expect(screen.queryByText(/unreadable and has been reset to defaults/i)).toBeNull();
    });
  });
});

/* #3376 — the 120 s background bulk fan-out (Plan 83) polls every analysed
   NON-active book. Before the fix it dispatched `applyPoll` per book, so the
   polled book's `pending` (empty, or that other book's own list) replaced the
   ACTIVE book's disk-hydrated pending. It must now dispatch
   `applyBackgroundPoll`: drift merges per bookId, pending is never written. */
describe('Layout — background revisions poll keeps the active book pending (#3376)', () => {
  function makeBgLibraryBook(bookId: string): LibraryBook {
    return {
      bookId,
      title: `Book ${bookId}`,
      author: 'Della Renwick',
      series: 'The Hollow Tide',
      seriesPosition: 1,
      isStandalone: false,
      status: 'complete',
      chapterCount: 1,
      completedChapters: 1,
      characterCount: 1,
      voiceCount: 1,
      lastWorkedOn: 'today',
      coverGradient: ['#000', '#fff'],
      tags: [],
    } as LibraryBook;
  }

  it('active book pending survives a non-active book bulk poll tick', async () => {
    /* null = nothing persisted on disk, so the per-book hydrate effect
       early-returns and cannot touch the seeded pending. The route lands
       on the cast (confirm) stage, not 'ready', so the active 30 s poll
       effect stays silent too — same guards the other openBook-driven
       tests in this file rely on. */
    getBookStateMock.mockResolvedValue(null);
    /* book-B answers the bulk tick with an EMPTY pending (the exact shape
       that used to clobber) plus one drift event of its own. */
    pollRevisionsBulkMock.mockResolvedValue({
      byBookId: {
        'book-B-slug': {
          pending: [],
          drift: [
            {
              id: 'd-b2',
              bookId: 'book-B-slug',
              characterId: 'eliza',
              chapterId: 1,
              chapterTitle: 'Chapter 1',
              severity: 'severe',
              factor: 'voice',
            } as DriftEvent,
          ],
        },
      },
    });

    const store = makeStore();
    store.dispatch(
      librarySlice.actions.hydrate({
        authors: [
          {
            name: 'Della Renwick',
            series: [
              {
                name: 'The Hollow Tide',
                books: [makeBgLibraryBook('book-A-slug'), makeBgLibraryBook('book-B-slug')],
              },
            ],
          },
        ],
      } as LibraryResponse),
    );
    store.dispatch(uiActions.openBook({ id: 'book-A-slug', status: 'cast_pending' }));
    /* The active book's disk-hydrated pending — this is what must survive. */
    store.dispatch(
      revisionsActions.applyServerState(revState('book-A-slug', F1, 1, ['r-active'])),
    );

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/book-A-slug/cast']}>
          <Routes>
            <Route path="/books/:bookId/cast" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    /* The background effect fetches immediately on mount, and book-A (the
       active book) must be excluded from the fan-out. */
    await waitFor(() => {
      expect(pollRevisionsBulkMock).toHaveBeenCalledWith({ bookIds: ['book-B-slug'] });
    });
    /* After the tick: book-B's drift merged in, and the active book's
       pending untouched. Under the old applyPoll dispatch the empty
       byBookId pending would have replaced ['r-active'] here. */
    await waitFor(() => {
      const s = store.getState();
      expect(s.revisions.drift.map((d) => d.id)).toContain('d-b2');
      expect(s.revisions.pending.map((r) => r.id)).toEqual(['r-active']);
    });
  });
});

describe('Layout — revisions polls (plan 286)', () => {
  function libraryOf(ids: string[]) {
    return {
      authors: [
        {
          name: 'Della Renwick',
          series: [
            {
              name: 'The Hollow Tide',
              books: ids.map((id) => ({
                bookId: id,
                title: `Book ${id}`,
                author: 'Della Renwick',
                series: 'The Hollow Tide',
                seriesPosition: 1,
                isStandalone: false,
                status: 'complete',
                chapterCount: 1,
                completedChapters: 1,
                characterCount: 1,
                voiceCount: 1,
                lastWorkedOn: 'today',
                coverGradient: ['#000', '#fff'],
                tags: [],
              })),
            },
          ],
        },
      ],
    } as unknown as LibraryResponse;
  }
  beforeEach(() => {
    _resetRevisionPollWarningsForTests();
  });
  async function noUnhandled(run: () => Promise<void>) {
    const seen: unknown[] = [];
    const on = (e: unknown) => seen.push(e);
    process.on('unhandledRejection', on);
    try {
      await run();
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      process.off('unhandledRejection', on);
    }
    expect(seen).toEqual([]);
  }

  it('a stale active poll (lower rev) does not clobber pending', async () => {
    getBookStateMock.mockResolvedValue(bookStateFor('b1', revState('b1', F1, 5, ['keep'])));
    // #3426 — the bounded read settles a couple of microtasks later than before; answer the poll on a timer so it still lands second.
    pollRevisionsMock.mockImplementation(
      () => new Promise((r) => setTimeout(() => r({ ...revState('b1', F1, 4, []), drift: [] }), 0)),
    );
    pollRevisionsBulkMock.mockResolvedValue({ byBookId: {} });
    const store = makeStore();
    act(() => {
      store.dispatch({ type: 'ui/openBook', payload: { id: 'b1', status: 'complete' } });
    });
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(pollRevisionsMock).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(store.getState().revisions.pending.map((p) => p.id)).toEqual(['keep']);
  });
  it('a failing active poll is caught', async () => {
    getBookStateMock.mockResolvedValue(null);
    pollRevisionsMock.mockRejectedValue(new Error('500'));
    pollRevisionsBulkMock.mockResolvedValue({ byBookId: {} });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await noUnhandled(async () => {
      const store = makeStore();
      act(() => {
        store.dispatch({ type: 'ui/openBook', payload: { id: 'b1', status: 'complete' } });
      });
      renderLayoutAt(store, 'b1');
      await waitFor(() => expect(pollRevisionsMock).toHaveBeenCalled());
    });
    warn.mockRestore();
  });
  it('D9 — a failing bulk poll is caught', async () => {
    getBookStateMock.mockResolvedValue(null);
    pollRevisionsBulkMock.mockRejectedValue(new Error('500'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await noUnhandled(async () => {
      const store = makeStore();
      store.dispatch(librarySlice.actions.hydrate(libraryOf(['active', 'bg1'])));
      act(() => {
        store.dispatch({ type: 'ui/openBook', payload: { id: 'active', status: 'cast_pending' } });
      });
      renderLayoutAt(store, 'active');
      await waitFor(() => expect(pollRevisionsBulkMock).toHaveBeenCalled());
    });
    warn.mockRestore();
  });
  it('D9 — a partial byBookId with errors still applies the healthy books', async () => {
    getBookStateMock.mockResolvedValue(null);
    pollRevisionsBulkMock.mockResolvedValue({
      byBookId: {
        good: {
          pending: [],
          drift: [
            {
              id: 'g',
              bookId: 'good',
              characterId: 'eliza',
              chapterId: 1,
              chapterTitle: 'C1',
              severity: 'severe',
              factor: 'voice',
            },
          ],
        },
      },
      errors: { bad: "Couldn't read this book's review state." },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = makeStore();
    store.dispatch(librarySlice.actions.hydrate(libraryOf(['active', 'good', 'bad'])));
    act(() => {
      store.dispatch({ type: 'ui/openBook', payload: { id: 'active', status: 'cast_pending' } });
    });
    renderLayoutAt(store, 'active');
    await waitFor(() =>
      expect(store.getState().revisions.drift.map((d) => d.id)).toContain('g'),
    );
    expect(warn.mock.calls.some((c) => String(c[0]).includes('bad'))).toBe(true);
    warn.mockRestore();
  });
  it('more than 50 background books are polled in chunks of at most 50', async () => {
    getBookStateMock.mockResolvedValue(null);
    pollRevisionsBulkMock.mockResolvedValue({ byBookId: {} });
    const ids = Array.from({ length: 121 }, (_, i) => `bk${i}`);
    const store = makeStore();
    store.dispatch(librarySlice.actions.hydrate(libraryOf(ids)));
    act(() => {
      store.dispatch({ type: 'ui/openBook', payload: { id: 'bk0', status: 'cast_pending' } });
    });
    renderLayoutAt(store, 'bk0');
    await waitFor(() => expect(pollRevisionsBulkMock).toHaveBeenCalledTimes(3));
    const sizes = pollRevisionsBulkMock.mock.calls.map(
      (c) => (c[0] as { bookIds: string[] }).bookIds.length,
    );
    expect(sizes).toEqual([50, 50, 20]);
  });
});

describe('Layout — A/B player routing (plan 286)', () => {
  const entry = (id: string, ch: number, triggeredBy: string, extra = {}) => ({ id, chapterId: ch, characterId: 'eliza', triggeredBy, segments: [], playable: true, hasPreviousAudio: true, ...extra });
  const S = (ids: ReturnType<typeof entry>[], rev = 1) => ({ bookId: 'b1', fileId: F1, rev, pending: ids, dismissed: [], acceptedSelections: {}, timeline: {} });
  /* RevisionDiffPlayer requires a resolved `chapter` to render (its own
     tests always pass one); getBookState resolves null below so Layout
     never hydrates chapters from the server, so seed them directly, once
     the empty read has landed. */
  const testChapter = (id: number): Chapter =>
    ({ id, title: `Chapter ${id}`, duration: '00:05:00', state: 'done', progress: 1, characters: {} } as Chapter);
  async function mounted(pending: ReturnType<typeof entry>[], middleware: Middleware[] = [revisionPlayerMiddleware]) {
    getBookStateMock.mockResolvedValue(null);
    pollRevisionsBulkMock.mockResolvedValue({ byBookId: {} });
    getChapterAudioPreviousMock.mockResolvedValue(null);
    const store = makeStore(middleware); // the production watcher by default, so toast assertions can fail
    openAt(store, 'b1');
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalled());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); // let the null hydrate land first
    /* After it: the empty read empties the chapter rows it names the book over. */
    act(() => { store.dispatch(chaptersSlice.actions.setChapters([testChapter(3), testChapter(5)])); });
    /* The null hydrate leaves manuscript.bookId unset; a loaded book has it, and
       the preview Approve's change-log append is gated on it (#3400 review 2). */
    act(() => { store.dispatch(manuscriptSlice.actions.hydrateFromBookState({ state: { bookId: 'b1', manuscriptId: 'mns_b1', title: 'Book b1' } as never, sentences: null })); });
    act(() => { store.dispatch(revisionsActions.applyServerState(S(pending))); });
    return store;
  }

  it('D6 — the player opens the requested entry, not pending[0]', async () => {
    const store = await mounted([entry('r-a', 3, 'Ay change'), entry('r-b', 5, 'Bee change')]);
    act(() => { store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-b', chapterId: 5 })); });
    const player = await screen.findByTestId('revision-diff-player');
    expect(within(player).getByText('Bee change')).toBeInTheDocument();
    expect(within(player).queryByText('Ay change')).toBeNull();
  });
  it('Commit selection accepts through the route and closes on success', async () => {
    acceptRevisionMock.mockResolvedValueOnce(S([], 2));
    const store = await mounted([entry('r-a', 3, 'Ay change')]);
    act(() => { store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-a', chapterId: 3 })); });
    fireEvent.click(await screen.findByRole('button', { name: /Commit selection/i }));
    await waitFor(() => expect(screen.queryByTestId('revision-diff-player')).toBeNull());
    expect(acceptRevisionMock).toHaveBeenCalledTimes(1);
    expect(acceptRevisionMock.mock.calls[0][0]).toEqual({ bookId: 'b1', revisionId: 'r-a', selection: {} });
    expect(store.getState().ui.openRevision).toBeNull();
  });
  it('a double-click on Commit selection sends one request', async () => {
    let release!: (v: unknown) => void;
    acceptRevisionMock.mockReturnValueOnce(new Promise((r) => (release = r)));
    const store = await mounted([entry('r-a', 3, 'Ay change')]);
    act(() => { store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-a', chapterId: 3 })); });
    const btn = await screen.findByRole('button', { name: /Commit selection/i });
    fireEvent.click(btn); fireEvent.click(btn);
    expect(acceptRevisionMock).toHaveBeenCalledTimes(1);
    await act(async () => { release(S([], 2)); });
  });
  it('a preview Approve fans out only after the accept succeeded', async () => {
    const store = await mounted([entry('r-a', 3, 'Ay change')]);
    act(() => {
      store.dispatch(castActions.hydrateCharacters([{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as never]));
      store.dispatch(uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [], reason: 'voice', note: '', completed: { reviewOutcome: 'recorded', stubFallback: false } }));
      store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-a', chapterId: 3 }));
    });
    acceptRevisionMock.mockRejectedValueOnce(new RevisionOpFailure('gone', 409, 'revision_gone', S([], 2)));
    fireEvent.click(await screen.findByRole('button', { name: /Approve.*regenerate the rest/i }));
    await waitFor(() => expect(acceptRevisionMock).toHaveBeenCalled());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(store.getState().changeLog.events.some((e) => e.type === 'regenerate')).toBe(false);
  });
  it('a successful preview Approve logs the regenerate, and the watcher fires no "resolved elsewhere" toast', async () => {
    acceptRevisionMock.mockResolvedValueOnce(S([], 2));
    const store = await mounted([entry('r-a', 3, 'Ay change')]);
    act(() => {
      store.dispatch(castActions.hydrateCharacters([{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as never]));
      store.dispatch(uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [], reason: 'voice', note: '', completed: { reviewOutcome: 'recorded', stubFallback: false } }));
      store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-a', chapterId: 3 }));
    });
    fireEvent.click(await screen.findByRole('button', { name: /Approve.*regenerate the rest/i }));
    await waitFor(() => expect(store.getState().changeLog.events.some((e) => e.type === 'regenerate')).toBe(true));
    expect(store.getState().ui.previewRegen).toBeNull();
    /* Non-vacuous only because `mounted` installs revisionPlayerMiddleware and a
       preview IS tied to chapter 3: the entry leaves the cache on this accept, and
       only revisionOpInFlight keeps the watcher from treating it as resolved
       elsewhere (mutation 5). */
    expect(store.getState().notifications.toasts.map((t) => t.message)).not.toContain('This preview was resolved elsewhere');
  });
  it('a legacy entry (no origin) opens as a server entry and is accepted through the route', async () => {
    acceptRevisionMock.mockResolvedValueOnce(S([], 2));
    const store = await mounted([entry('revision:3:eliza', 3, 'Legacy take')]);
    act(() => { store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'revision:3:eliza', chapterId: 3 })); });
    fireEvent.click(await screen.findByRole('button', { name: /Commit selection/i }));
    await waitFor(() => expect(acceptRevisionMock).toHaveBeenCalledWith({ bookId: 'b1', revisionId: 'revision:3:eliza', selection: {} }));
  });
  it('a reject answering no_previous_audio switches the footer to Keep new take', async () => {
    rejectRevisionMock.mockRejectedValueOnce(new RevisionOpFailure('x', 409, 'no_previous_audio', S([entry('r-a', 3, 'Ay change')])));
    const store = await mounted([entry('r-a', 3, 'Ay change')]);
    act(() => { store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-a', chapterId: 3 })); });
    fireEvent.click(await screen.findByRole('button', { name: /Reject draft/i }));
    expect(await screen.findByRole('button', { name: /Keep new take/i })).toBeInTheDocument();
  });
  it('stub Approve fans out and makes no revisions call', async () => {
    const store = await mounted([]);
    act(() => {
      store.dispatch(castActions.hydrateCharacters([{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as never]));
      store.dispatch(uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [], reason: 'voice', note: '',
        stub: entry('revision:3:eliza', 3, 'Eliza voice change', { hasPreviousAudio: false }),
        completed: { reviewOutcome: 'none', stubFallback: true } }));
      store.dispatch(uiActions.setOpenRevision({ kind: 'preview-stub' }));
    });
    fireEvent.click(await screen.findByRole('button', { name: /Approve.*regenerate the rest/i }));
    await waitFor(() => expect(store.getState().changeLog.events.some((e) => e.type === 'regenerate')).toBe(true));
    expect(acceptRevisionMock).not.toHaveBeenCalled();
    expect(restorePreviousUnrecordedMock).not.toHaveBeenCalled();
  });
  it('stub Reject with preserved audio calls restore-unrecorded', async () => {
    restorePreviousUnrecordedMock.mockResolvedValueOnce('restored');
    const store = await mounted([]);
    act(() => {
      store.dispatch(uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [], reason: 'voice', note: '',
        stub: entry('revision:3:eliza', 3, 'Eliza voice change', { hasPreviousAudio: true }),
        completed: { reviewOutcome: 'none', stubFallback: true } }));
      store.dispatch(uiActions.setOpenRevision({ kind: 'preview-stub' }));
    });
    fireEvent.click(await screen.findByRole('button', { name: /Reject.*re-adjust/i }));
    await waitFor(() => expect(restorePreviousUnrecordedMock).toHaveBeenCalledWith({ bookId: 'b1', chapterId: 3 }));
    await waitFor(() => expect(store.getState().ui.previewRegen).toBeNull());
  });
  it('#1 — a preview stub for another book never renders, even with openRevision set', async () => {
    /* No watcher here: this pins the layout's own gate, not the watcher's hide rule (Task 21). */
    const store = await mounted([], []);
    act(() => {
      store.dispatch(uiActions.setPreviewRegen({ bookId: 'b2', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [], reason: 'voice', note: '',
        stub: entry('revision:3:eliza', 3, 'Eliza voice change', { hasPreviousAudio: true }) }));
      store.dispatch(uiActions.setOpenRevision({ kind: 'preview-stub' }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.queryByTestId('revision-diff-player')).toBeNull();
    expect(store.getState().ui.previewRegen?.stub?.id).toBe('revision:3:eliza'); // hidden, not cleared
  });
  it('OD28 — closing a stub player only hides it; with nothing else pending and no engine pinned, the Status pill still counts and re-opens it', async () => {
    const store = await mounted([]);
    /* Pass 4 #6 — a STUB-ONLY state: no cache entry, and no TTS control to keep
       the pill up. The FRONTEND_ACCOUNT_DEFAULTS key is 'kokoro-v1', and any key
       (Gemini included) puts its engine into enginesToShow on a ready stage, so
       only an unset key leaves showTtsControls false (selectDefaultTtsEngine:
       "null when no default key has hydrated yet"). */
    act(() => { store.dispatch(accountSlice.actions.setDefaultTtsModelKey(null as never)); });
    /* Precondition: nothing else shows the pill, so only the stub can bring it
       back. If this fails, neutralise whatever else shows it in THIS test;
       never drop the precondition — without it the test cannot fail. */
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.queryByTestId('status-pill')).toBeNull();
    act(() => {
      store.dispatch(uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [], reason: 'voice', note: '',
        stub: entry('revision:3:eliza', 3, 'Eliza voice change', { hasPreviousAudio: true }), completed: { reviewOutcome: 'none', stubFallback: true } }));
      store.dispatch(uiActions.setOpenRevision({ kind: 'preview-stub' }));
    });
    await screen.findByTestId('revision-diff-player');
    act(() => { store.dispatch(uiActions.setOpenRevision(null)); }); // exactly what the player's back-arrow onClose dispatches
    await waitFor(() => expect(screen.queryByTestId('revision-diff-player')).toBeNull());
    expect(store.getState().ui.previewRegen?.stub?.id).toBe('revision:3:eliza');
    const pill = await screen.findByTestId('status-pill');
    expect(pill).toHaveAttribute('aria-label', 'Status — Revisions 1'); // top-bar.tsx summarizeStatus: label 'Revisions', detail '1'
    fireEvent.click(pill);
    const section = await screen.findByTestId('status-popover-revisions');
    fireEvent.click(within(section).getByRole('button', { name: /1 revision pending · Open/ }));
    expect(await screen.findByTestId('revision-diff-player')).toBeInTheDocument();
    expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' });
  });

  async function openFromStatus(store: Awaited<ReturnType<typeof mounted>>) {
    fireEvent.click(await screen.findByTestId('status-pill'));
    const section = await screen.findByTestId('status-popover-revisions');
    fireEvent.click(within(section).getByRole('button', { name: /pending · Open/ }));
    return store;
  }
  it('PR #3594 review — the Status popover reopens the preview\'s own recorded entry, not the older pending[0]', async () => {
    const store = await mounted([entry('r-old', 2, 'Old fix-audio take'), entry('r-prev', 5, 'Preview take')]);
    act(() => {
      store.dispatch(castActions.hydrateCharacters([{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as never]));
      store.dispatch(uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'eliza', previewChapterId: 5, remainingChapterIds: [], reason: 'voice', note: '', completed: { reviewOutcome: 'recorded', stubFallback: false } }));
    });
    await openFromStatus(store);
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r-prev', chapterId: 5 });
    const player = await screen.findByTestId('revision-diff-player');
    expect(within(player).getByText('Preview take')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Approve.*regenerate the rest/i })).toBeInTheDocument();
  });
  it('PR #3594 review — with a stub (no recorded entry) the popover still opens the stub ahead of an older pending take', async () => {
    const store = await mounted([entry('r-old', 2, 'Old fix-audio take')]);
    act(() => {
      store.dispatch(uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'eliza', previewChapterId: 5, remainingChapterIds: [], reason: 'voice', note: '',
        stub: entry('revision:5:eliza', 5, 'Eliza voice change', { hasPreviousAudio: true }) }));
    });
    await openFromStatus(store);
    expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' });
  });
  describe('#5034 — a details-pending preview owns only the entry its frame named', () => {
    const owedPreview = {
      bookId: 'b1', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [4], reason: 'voice' as const, note: '',
      completed: { stubFallback: false, detailsPending: true, owedEntryId: 'rOwed' },
    };
    async function withSplice() {
      const store = await mounted([entry('r-old', 2, 'Old fix-audio take'), entry('r-splice', 3, 'Splice change')]);
      act(() => {
        store.dispatch(castActions.hydrateCharacters([{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as never]));
        store.dispatch(uiActions.setPreviewRegen(owedPreview));
      });
      return store;
    }
    it('the Status pill does not adopt another entry for the chapter as the previews own', async () => {
      const store = await withSplice();
      await openFromStatus(store);
      expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r-old', chapterId: 2 });
    });
    it('another entry for the chapter opens in review mode, and Commit selection fans nothing out', async () => {
      acceptRevisionMock.mockResolvedValueOnce(S([], 2));
      const store = await withSplice();
      act(() => { store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-splice', chapterId: 3 })); });
      await screen.findByTestId('revision-diff-player');
      expect(screen.queryByRole('button', { name: /Approve.*regenerate the rest/i })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Commit selection/i }));
      await waitFor(() => expect(acceptRevisionMock).toHaveBeenCalledTimes(1));
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(store.getState().changeLog.events.some((e) => e.type === 'regenerate')).toBe(false);
      expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4] });
    });
    it('Reject of another entry for the chapter keeps the preview', async () => {
      rejectRevisionMock.mockResolvedValueOnce(S([], 2));
      const store = await withSplice();
      act(() => { store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-splice', chapterId: 3 })); });
      fireEvent.click(await screen.findByRole('button', { name: /Reject draft/i }));
      await waitFor(() => expect(rejectRevisionMock).toHaveBeenCalledTimes(1));
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4] });
    });
    it('#5400 — Reject draft of another entry answering revision_gone keeps the preview', async () => {
      rejectRevisionMock.mockRejectedValueOnce(new RevisionOpFailure('gone', 409, 'revision_gone', S([], 2)));
      const store = await withSplice();
      act(() => { store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-splice', chapterId: 3 })); });
      fireEvent.click(await screen.findByRole('button', { name: /Reject draft/i }));
      await waitFor(() => expect(rejectRevisionMock).toHaveBeenCalledTimes(1));
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4] });
    });
    it('#5400 — Commit selection of another entry answering revision_not_found keeps the preview', async () => {
      acceptRevisionMock.mockRejectedValueOnce(new RevisionOpFailure('nf', 404, 'revision_not_found', S([], 2)));
      const store = await withSplice();
      act(() => { store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-splice', chapterId: 3 })); });
      await screen.findByTestId('revision-diff-player');
      fireEvent.click(screen.getByRole('button', { name: /Commit selection/i }));
      await waitFor(() => expect(acceptRevisionMock).toHaveBeenCalledTimes(1));
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4] });
    });
    describe('ruling (a) — a preview still rendering (no `completed`) owns no entry of its chapter', () => {
      const rendering = {
        bookId: 'b1', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [4, 5], reason: 'voice' as const, note: '',
      };
      async function withOlderEntry() {
        const store = await mounted([entry('r-old3', 3, 'Older undecided take')]);
        act(() => {
          store.dispatch(castActions.hydrateCharacters([{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as never]));
          store.dispatch(uiActions.setPreviewRegen(rendering));
        });
        await openFromStatus(store);
        expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r-old3', chapterId: 3 });
        await screen.findByTestId('revision-diff-player');
        expect(screen.queryByRole('button', { name: /Approve.*regenerate the rest/i })).toBeNull();
        return store;
      }
      it('Approve of an older entry opened from the pill fans nothing out and keeps the preview', async () => {
        acceptRevisionMock.mockResolvedValueOnce(S([], 2));
        const store = await withOlderEntry();
        fireEvent.click(screen.getByRole('button', { name: /Commit selection/i }));
        await waitFor(() => expect(acceptRevisionMock).toHaveBeenCalledTimes(1));
        await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
        expect(store.getState().changeLog.events.some((e) => e.type === 'regenerate')).toBe(false);
        expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4, 5] });
      });
      it('Reject of an older entry opened from the pill keeps the preview', async () => {
        rejectRevisionMock.mockResolvedValueOnce(S([], 2));
        const store = await withOlderEntry();
        fireEvent.click(screen.getByRole('button', { name: /Reject draft/i }));
        await waitFor(() => expect(rejectRevisionMock).toHaveBeenCalledTimes(1));
        await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
        expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4, 5] });
      });
    });
    it('the owed entry itself is the preview: the pill opens it, Approve fans out', async () => {
      acceptRevisionMock.mockResolvedValueOnce(S([], 2));
      const store = await mounted([entry('r-old', 2, 'Old fix-audio take'), entry('rOwed', 3, 'Owed take')]);
      act(() => {
        store.dispatch(castActions.hydrateCharacters([{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as never]));
        store.dispatch(uiActions.setPreviewRegen({ ...owedPreview, remainingChapterIds: [] }));
      });
      await openFromStatus(store);
      expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'rOwed', chapterId: 3 });
      fireEvent.click(await screen.findByRole('button', { name: /Approve.*regenerate the rest/i }));
      await waitFor(() => expect(store.getState().changeLog.events.some((e) => e.type === 'regenerate')).toBe(true));
      expect(store.getState().ui.previewRegen).toBeNull();
    });
    it('#5396 part 2 — an older entry open in the player swapped for the preview\'s owed entry: the player follows it, in preview mode', async () => {
      const store = await mounted([entry('r-old3', 3, 'Older undecided take')]);
      act(() => {
        store.dispatch(castActions.hydrateCharacters([{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as never]));
        store.dispatch(uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [4], reason: 'voice', note: '',
          completed: { reviewOutcome: 'recorded', stubFallback: false, owedEntryId: 'rOwed' } }));
        store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r-old3', chapterId: 3 }));
      });
      await screen.findByTestId('revision-diff-player');
      expect(screen.queryByRole('button', { name: /Approve.*regenerate the rest/i })).toBeNull(); // the older entry is not the preview's
      act(() => { store.dispatch(revisionsActions.applyPoll({ ...S([entry('rOwed', 3, 'Owed take')], 2), drift: [] } as never)); });
      expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'rOwed', chapterId: 3 });
      expect(store.getState().ui.previewRegen).not.toBeNull();
      expect(await screen.findByRole('button', { name: /Approve.*regenerate the rest/i })).toBeTruthy();
    });
    it('#5396 — a recorded preview naming its owed entry keeps its own stub in preview mode', async () => {
      const store = await mounted([entry('r-old', 2, 'Old fix-audio take')]);
      act(() => {
        store.dispatch(castActions.hydrateCharacters([{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as never]));
        store.dispatch(uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'eliza', previewChapterId: 3, remainingChapterIds: [4], reason: 'voice', note: '',
          completed: { reviewOutcome: 'recorded', stubFallback: true, owedEntryId: 'rOwed' } }));
        store.dispatch(uiActions.openPreviewStub(entry('revision:3:eliza', 3, 'Eliza voice change')));
      });
      await screen.findByTestId('revision-diff-player');
      expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' });
      expect(screen.getByRole('button', { name: /Approve.*regenerate the rest/i })).toBeInTheDocument();
    });
    it('a preview of another book never owns the open entry, even when its owed id matches', async () => {
      acceptRevisionMock.mockResolvedValueOnce(S([], 2));
      const store = await mounted([entry('rOwed', 3, 'Owed take')]);
      act(() => {
        store.dispatch(uiActions.setPreviewRegen({ ...owedPreview, bookId: 'b2', remainingChapterIds: [] }));
        store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'rOwed', chapterId: 3 }));
      });
      await screen.findByTestId('revision-diff-player');
      expect(screen.queryByRole('button', { name: /Approve.*regenerate the rest/i })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Commit selection/i }));
      await waitFor(() => expect(acceptRevisionMock).toHaveBeenCalledTimes(1));
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(store.getState().changeLog.events.some((e) => e.type === 'regenerate')).toBe(false);
    });
    it('Reject of the owed entry drops the preview', async () => {
      rejectRevisionMock.mockResolvedValueOnce(S([], 2));
      const store = await mounted([entry('rOwed', 3, 'Owed take')]);
      act(() => {
        store.dispatch(uiActions.setPreviewRegen(owedPreview));
        store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'rOwed', chapterId: 3 }));
      });
      fireEvent.click(await screen.findByRole('button', { name: /Reject.*re-adjust/i }));
      await waitFor(() => expect(store.getState().ui.previewRegen).toBeNull());
    });
  });
  it('PR #3594 review — with no preview the popover opens pending[0]', async () => {
    const store = await mounted([entry('r-old', 2, 'Old fix-audio take'), entry('r-b', 5, 'Bee change')]);
    await openFromStatus(store);
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r-old', chapterId: 2 });
  });
});


describe('Layout — analysis gaps reach the chapters slice (#3435 decision F / O2)', () => {
  it("the layout's book-state hydrate carries unattributedChapterIds and failedChapterErrors into analysisGapById", async () => {
    getBookStateMock.mockResolvedValue({
      state: {
        bookId: 'b1',
        manuscriptId: 'mns1',
        title: 'Test Book',
        author: 'Author',
        series: null,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-chapter-1' },
          { id: 2, title: 'Chapter 2', slug: '02-chapter-2' },
          { id: 3, title: 'Chapter 3', slug: '03-chapter-3' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      cast: { characters: [] },
      manuscript: { wordCount: 0, format: 'plaintext' },
      manuscriptEdits: null,
      revisions: null,
      completedSlugs: [],
      chapterCharacters: {},
      changeLog: null,
      analysis: {
        failedChapterIds: [1],
        failedChapterErrors: {
          '1': { code: 'analyzer-timeout', message: 'Attribution broke.', remediation: '', phase: 'attribution' },
        },
        stage1Ready: true,
        resumeRequired: false,
        unattributedChapterIds: [2],
      },
    });
    const store = makeStore();
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_confirmed' }));
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/listen']}>
          <Routes>
            <Route path="/books/:bookId/listen" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    await waitFor(() => {
      expect(store.getState().chapters.analysisGapById).toEqual({
        1: { message: 'Attribution broke.' },
        2: { message: "Analysis didn't finish for this chapter." },
      });
    });
  });
});

describe("Layout — Confirm's voice-match waits for its own book's cast (#3435, PR #3505 pass 5)", () => {
  /* The voice-match effect fires on stage=confirm using whatever cast the
     slice holds, and its result is a persisted action (applyVoiceMatches), so
     while the slices still hold book B it would PUT B's cast to A's
     cast.json. A's read is held open to pin that window; the persistence
     middleware is real because an in-memory-only check cannot see the PUT. */

  const bookOf = (bookId: string) => ({
    state: { bookId, manuscriptId: 'm1', title: 'Book A', castConfirmed: false, chapters: [] },
    cast: { characters: [{ id: 'a-villain', name: 'Villain', role: 'Antagonist', color: 'magenta' }] },
    manuscript: null,
    manuscriptEdits: null,
    revisions: null,
    completedSlugs: [],
    chapterCharacters: {},
    changeLog: null,
  });

  function seedBookBInSlices(store: ReturnType<typeof makeStoreWithScopeAndPersistence>) {
    store.dispatch(
      manuscriptSlice.actions.hydrateFromBookState({
        state: { bookId: 'b2', manuscriptId: 'm2', title: 'Book B' } as never,
        sentences: null,
      }),
    );
    store.dispatch(
      castSlice.actions.hydrateCharacters([{ id: 'b-hero', name: 'Hero', role: 'Protagonist', color: 'peach' }]),
    );
  }

  async function assertMatchWaitsForBookA(store: ReturnType<typeof makeStoreWithScopeAndPersistence>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    getBookStateMock.mockImplementation(async (bookId: string) => {
      await gate;
      return bookOf(bookId);
    });

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/confirm']}>
          <Routes>
            <Route path="/books/:bookId/confirm" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledWith('b1', expect.any(AbortSignal)));
    expect(store.getState().ui.stage).toMatchObject({ kind: 'confirm', bookId: 'b1' });
    // Past the 500 ms persistence debounce: a wrongly-fired match would have PUT by now.
    await new Promise((resolve) => setTimeout(resolve, 700));

    expect(matchVoicesMock).not.toHaveBeenCalled();
    expect(putBookStateMock.mock.calls.filter(([, req]) => (req as { slice: string }).slice === 'cast')).toEqual([]);

    release();
    await waitFor(() => expect(matchVoicesMock).toHaveBeenCalledTimes(1));
    expect(matchVoicesMock).toHaveBeenCalledWith({
      bookId: 'b1',
      characters: [expect.objectContaining({ id: 'a-villain' })],
    });
    await waitFor(() => {
      const castPuts = putBookStateMock.mock.calls.filter(([, req]) => (req as { slice: string }).slice === 'cast');
      expect(castPuts).toHaveLength(1);
      expect(castPuts[0][0]).toBe('b1');
      const patch = (castPuts[0][1] as { patch: { characters: Array<{ id: string }> } }).patch;
      expect(patch.characters.map((c) => c.id)).toEqual(['a-villain']);
    });
  }

  it("P5a: a skipped analysis result for A (slices still hold B) does not voice-match B's cast into A", async () => {
    const store = makeStoreWithScopeAndPersistence();
    seedBookBInSlices(store);
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'analysing', manuscriptId: 'm1' }));
    store.dispatch(uiActions.analysisComplete({ bookId: 'b1' }));
    await assertMatchWaitsForBookA(store);
  });

  it("P5b: opening cast-pending A from the library after viewing B does not voice-match B's cast into A", async () => {
    const store = makeStoreWithScopeAndPersistence();
    seedBookBInSlices(store);
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));
    await assertMatchWaitsForBookA(store);
  });
});

describe("Layout — Confirm's voice match re-runs when the cast changes mid-match (#3840)", () => {
  /* The voice-match effect spends its once-per-book guard before the match
     answers. A cast change mid-match runs the effect cleanup, which throws
     the response away; the re-run must then match the current roster, while a
     match that already answered stays spent. Characters carry no voiceState. */
  const bookOf = (bookId: string) => ({
    state: { bookId, manuscriptId: 'm1', title: 'Book A', castConfirmed: false, chapters: [] },
    cast: { characters: [{ id: 'a-villain', name: 'Villain', role: 'Antagonist', color: 'magenta' }] },
    manuscript: null,
    manuscriptEdits: null,
    revisions: null,
    completedSlugs: [],
    chapterCharacters: {},
    changeLog: null,
  });

  const matchFor = (voiceId: string) => ({
    matches: [
      {
        characterId: 'a-villain',
        candidates: [
          { voiceId, fromBookId: 'Z', fromCharacterId: 'z', fromBookTitle: 'Zed', score: 0.9, factors: [] },
        ],
      },
    ],
  });

  const sidekick = { id: 'a-sidekick', name: 'Sidekick', role: 'Supporting', color: 'peach' } as never;

  function renderConfirm(store: ReturnType<typeof makeStoreWithScopeAndPersistence>) {
    getBookStateMock.mockImplementation(async (bookId: string) => bookOf(bookId));
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/confirm']}>
          <Routes>
            <Route path="/books/:bookId/confirm" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
  }

  const voiceIdOf = (store: ReturnType<typeof makeStoreWithScopeAndPersistence>, id: string) =>
    store.getState().cast.characters.find((c) => c.id === id)?.voiceId;

  it('T1: a character added while the match is in flight re-arms it, and the cancelled answer is dropped', async () => {
    let resolveFirst!: (value: ReturnType<typeof matchFor>) => void;
    matchVoicesMock.mockReset();
    matchVoicesMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(matchFor('second-voice'));

    const store = makeStoreWithScopeAndPersistence();
    renderConfirm(store);
    await waitFor(() =>
      expect(matchVoicesMock).toHaveBeenCalledWith({
        bookId: 'b1',
        characters: [expect.objectContaining({ id: 'a-villain' })],
      }),
    );

    act(() => {
      store.dispatch(castSlice.actions.addCharacter(sidekick));
    });
    await waitFor(() => expect(matchVoicesMock).toHaveBeenCalledTimes(2));
    expect(matchVoicesMock.mock.calls[1][0]).toMatchObject({
      bookId: 'b1',
      characters: [expect.objectContaining({ id: 'a-villain' }), expect.objectContaining({ id: 'a-sidekick' })],
    });

    resolveFirst(matchFor('stale-voice'));
    await act(async () => {});
    await waitFor(() => expect(voiceIdOf(store, 'a-villain')).toBe('second-voice'));
    expect(voiceIdOf(store, 'a-villain')).not.toBe('stale-voice');
  });

  it('T2: a character added after the match answered does not run it again', async () => {
    matchVoicesMock.mockReset();
    matchVoicesMock.mockResolvedValue(matchFor('first-voice'));

    const store = makeStoreWithScopeAndPersistence();
    renderConfirm(store);
    await waitFor(() => expect(voiceIdOf(store, 'a-villain')).toBe('first-voice'));

    act(() => {
      store.dispatch(castSlice.actions.addCharacter(sidekick));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(matchVoicesMock).toHaveBeenCalledTimes(1);
  });

  it('S1: the roster swapping to different ids at the same count re-arms the match', async () => {
    let resolveFirst!: (value: ReturnType<typeof matchFor>) => void;
    matchVoicesMock.mockReset();
    matchVoicesMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({ matches: [] });

    const store = makeStoreWithScopeAndPersistence();
    renderConfirm(store);
    await waitFor(() => expect(matchVoicesMock).toHaveBeenCalledTimes(1));

    act(() => {
      store.dispatch(castSlice.actions.hydrateCharacters([sidekick]));
    });
    await waitFor(() => expect(matchVoicesMock).toHaveBeenCalledTimes(2));
    expect(matchVoicesMock.mock.calls[1][0]).toMatchObject({
      bookId: 'b1',
      characters: [expect.objectContaining({ id: 'a-sidekick' })],
    });

    resolveFirst(matchFor('stale-voice'));
    await act(async () => {});
  });

  it('M1: a rejected match stays spent, so a later roster change does not run it again', async () => {
    /* The rejection branch rethrows (behaves as before); absorb it so the
       runner does not fail on the unhandled rejection. */
    const saved = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', () => {});
    try {
      matchVoicesMock.mockReset();
      matchVoicesMock.mockRejectedValue(new Error('match failed'));

      const store = makeStoreWithScopeAndPersistence();
      renderConfirm(store);
      await waitFor(() => expect(matchVoicesMock).toHaveBeenCalledTimes(1));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      act(() => {
        store.dispatch(castSlice.actions.addCharacter(sidekick));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(matchVoicesMock).toHaveBeenCalledTimes(1);
    } finally {
      process.removeAllListeners('unhandledRejection');
      for (const l of saved) process.on('unhandledRejection', l as never);
    }
  });
});

describe('Layout — a failed save on leaving a book is re-sent before the re-read (#3421)', () => {
  const elizaOf = (name: string) => ({ id: 'eliza', name, role: '', color: 'narrator' }) as Character;

  /* A disk model behind the mocked api: `disk` is what getBookState reads and
     what a successful cast PUT overwrites; `calls` is the ordered log the
     assertions read. The failure is armed by the test AFTER the edit, so a cast
     PUT Layout sends on its own (the confirm-stage voice match) is never the one
     that fails. */
  function diskModel(store: ReturnType<typeof makeStoreWithScopeAndPersistence>) {
    const disk: Record<string, Character[]> = { A: [elizaOf('Eliza')], B: [{ id: 'b-hero', name: 'Hero', role: '', color: 'peach' } as Character] };
    const calls: string[] = [];
    const model = { disk, calls, failNextCastPutsForA: 0 };
    getBookStateMock.mockImplementation(async (id: string) => {
      calls.push(`get:${id}`);
      return bookStateFor(id, revState(id, null, 0, []), { cast: { characters: disk[id] } });
    });
    putBookStateMock.mockImplementation(async (id: string, req: { slice: string; patch: { characters?: Character[] } }) => {
      if (id === 'A' && req.slice === 'cast' && model.failNextCastPutsForA > 0) {
        model.failNextCastPutsForA -= 1;
        calls.push('put:A:cast:fail');
        throw new Error('Book state PUT failed (503): down');
      }
      if (req.slice === 'cast') disk[id] = req.patch.characters!;
      calls.push(`put:${id}:${req.slice}:ok`);
    });
    let toasted = false;
    const unsubscribe = store.subscribe(() => {
      if (!toasted && store.getState().notifications.toasts.some((t) => t.dedupeKey === 'book-persist-failed:A')) {
        toasted = true;
        calls.push('toast');
      }
    });
    return { ...model, model, unsubscribe };
  }

  const castPutsForA = () =>
    putBookStateMock.mock.calls.filter(([id, req]) => id === 'A' && (req as { slice: string }).slice === 'cast').length;
  const hasFailToast = (store: ReturnType<typeof makeStoreWithScopeAndPersistence>) =>
    store.getState().notifications.toasts.some((t) => t.kind === 'error' && t.dedupeKey === 'book-persist-failed:A');

  /* Open A, wait for it to land, and flush whatever Layout queued on its own. */
  async function openAAndSettle(store: ReturnType<typeof makeStoreWithScopeAndPersistence>) {
    openAt(store as never, 'A');
    renderLayoutAt(store as never, 'A');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    await act(async () => { await store.dispatch(flushBookPersistence('A') as never); });
  }
  const renameEliza = (store: ReturnType<typeof makeStoreWithScopeAndPersistence>) =>
    act(() => { store.dispatch(castActions.renameCharacter({ characterId: 'eliza', name: 'Eliza Vane' })); });
  const elizaName = (store: ReturnType<typeof makeStoreWithScopeAndPersistence>) =>
    store.getState().cast.characters.find((c) => c.id === 'eliza')?.name;

  it('repro: the save sent on leaving fails once, the retry lands, and the edit survives the return', async () => {
    const store = makeStoreWithScopeAndPersistence();
    const m = diskModel(store);
    try {
      await openAAndSettle(store);
      m.model.failNextCastPutsForA = 1;
      renameEliza(store);
      act(() => { store.dispatch(uiActions.goHome()); });
      await waitFor(() => expect(m.calls).toContain('put:A:cast:fail'));
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
      openAt(store as never, 'A');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'), { timeout: 4000 });

      expect(m.disk.A[0].name).toBe('Eliza Vane');
      expect(elizaName(store)).toBe('Eliza Vane');
      const lastGetA = m.calls.lastIndexOf('get:A');
      expect(lastGetA).toBeGreaterThan(m.calls.lastIndexOf('put:A:cast:ok'));
      expect(m.calls.lastIndexOf('put:A:cast:ok')).toBeGreaterThan(m.calls.indexOf('put:A:cast:fail'));
      expect(hasFailToast(store)).toBe(false);
    } finally {
      m.unsubscribe();
    }
  });

  it('exhausted: every retry fails, a toast is shown, and only then is the book re-read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const m = diskModel(store);
    try {
      await openAAndSettle(store);
      m.model.failNextCastPutsForA = Infinity;
      const putsBefore = castPutsForA();
      renameEliza(store);
      act(() => { store.dispatch(uiActions.goHome()); });
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      expect(castPutsForA() - putsBefore).toBe(4);
      expect(hasFailToast(store)).toBe(true);

      openAt(store as never, 'A');
      /* #3421 retention: the given-up save is kept, so the return re-sends it
         first (4 more failing PUTs, ~7 s of backoff) before the re-read. */
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
      await waitFor(() => expect(elizaName(store)).toBe('Eliza'));
      expect(m.calls.indexOf('toast')).toBeGreaterThanOrEqual(0);
      expect(m.calls.indexOf('toast')).toBeLessThan(m.calls.lastIndexOf('get:A'));
      expect(m.disk.A[0].name).toBe('Eliza');
    } finally {
      m.unsubscribe();
    }
  });

  it('exhausted, then the server recovers: the reverted edit is not silently re-sent on the next leave', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    /* The confirm-stage voice match PUTs the cast it re-reads, and that newer
       edit would itself replace the kept save. Hold it back so the kept save
       is the only thing that could reach disk. */
    matchVoicesMock.mockReturnValue(new Promise(() => {}));
    const store = makeStoreWithScopeAndPersistence();
    const m = diskModel(store);
    try {
      await openAAndSettle(store);
      m.model.failNextCastPutsForA = Infinity;
      renameEliza(store);
      act(() => { store.dispatch(uiActions.goHome()); });
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
      await waitFor(() => expect(elizaName(store)).toBe('Eliza'));

      m.model.failNextCastPutsForA = 0;
      const putsAtRecovery = putBookStateMock.mock.calls.length;
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });

      /* Layout may still PUT the (old-named) cast it re-read; the reverted
         rename must not be among the PUTs. */
      const stale = putBookStateMock.mock.calls
        .slice(putsAtRecovery)
        .filter(
          ([id, req]) =>
            id === 'A' &&
            (req as { slice: string; patch: { characters?: Character[] } }).slice === 'cast' &&
            (req as { patch: { characters?: Character[] } }).patch.characters?.some((c) => c.name === 'Eliza Vane'),
        );
      expect(stale).toHaveLength(0);
      expect(m.disk.A[0].name).toBe('Eliza');
    } finally {
      m.unsubscribe();
    }
  });

  it('control: staying on the book, the retry heals a failed save with no toast', async () => {
    const store = makeStoreWithScopeAndPersistence();
    const m = diskModel(store);
    try {
      await openAAndSettle(store);
      m.model.failNextCastPutsForA = 1;
      renameEliza(store);
      await waitFor(() => expect(m.calls).toContain('put:A:cast:fail'));
      await waitFor(() => expect(m.disk.A[0].name).toBe('Eliza Vane'), { timeout: 4000 });
      expect(hasFailToast(store)).toBe(false);
    } finally {
      m.unsubscribe();
    }
  });
});

describe('Layout — a stalled save before the re-read is bounded (#3426)', () => {
  const elizaOf = (name: string) => ({ id: 'eliza', name, role: '', color: 'narrator' }) as Character;
  type Store = ReturnType<typeof makeStoreWithScopeAndPersistence>;

  /* As the #3421 block's disk model, but the cast PUT for A is controllable:
     when `armed`, it returns a deferred the test settles by hand. */
  function stallModel() {
    const disk: Record<string, Character[]> = { A: [elizaOf('Eliza')], B: [{ id: 'b-hero', name: 'Hero', role: '', color: 'peach' } as Character] };
    const calls: string[] = [];
    const model = {
      disk,
      calls,
      armed: false,
      /* when set, every cast PUT for A is refused with a transport failure */
      failPuts: false,
      /* index in `calls` at which the edit first reached disk (-1: not yet) */
      landedAt: -1,
      stalled: null as null | { resolve: () => void; reject: (e: Error) => void },
    };
    const landed = (chars: Character[]) => {
      if (model.landedAt < 0 && chars.some((c) => c.name === 'Eliza Vane')) model.landedAt = calls.length;
    };
    getBookStateMock.mockImplementation(async (id: string) => {
      calls.push(`get:${id}`);
      return bookStateFor(id, revState(id, null, 0, []), { cast: { characters: disk[id] } });
    });
    putBookStateMock.mockImplementation((id: string, req: { slice: string; patch: { characters?: Character[] } }) => {
      if (id === 'A' && req.slice === 'cast' && model.failPuts) {
        calls.push('put:A:cast:503');
        return Promise.reject(new Error('Book state PUT failed (503): down'));
      }
      if (id === 'A' && req.slice === 'cast' && model.armed) {
        return new Promise<void>((resolve, reject) => {
          model.stalled = {
            resolve: () => {
              landed(req.patch.characters!);
              disk[id] = req.patch.characters!;
              calls.push('put:A:cast:ok');
              resolve();
            },
            reject,
          };
        });
      }
      if (req.slice === 'cast') {
        if (id === 'A') landed(req.patch.characters!);
        disk[id] = req.patch.characters!;
      }
      calls.push(`put:${id}:${req.slice}:ok`);
      return Promise.resolve();
    });
    return model;
  }

  const castPutsForA = () =>
    putBookStateMock.mock.calls.filter(([id, req]) => id === 'A' && (req as { slice: string }).slice === 'cast').length;
  const hasNotice = (store: Store) =>
    store.getState().notifications.toasts.some((t) => t.dedupeKey === 'revisions-hydrate-failed');
  const getsA = (calls: string[]) => calls.filter((c) => c === 'get:A').length;
  /* the first read of A issued at or after index `from` of the call log */
  const firstGetAFrom = (calls: string[], from: number) => calls.findIndex((c, i) => i >= from && c === 'get:A');
  async function openAAndSettle(store: Store) {
    openAt(store as never, 'A');
    renderLayoutAt(store as never, 'A');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    await act(async () => { await store.dispatch(flushBookPersistence('A') as never); });
  }
  const renameEliza = (store: Store) =>
    act(() => { store.dispatch(castActions.renameCharacter({ characterId: 'eliza', name: 'Eliza Vane' })); });
  const elizaName = (store: Store) => store.getState().cast.characters.find((c) => c.id === 'eliza')?.name;
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  async function stallAndLeave(store: Store, m: ReturnType<typeof stallModel>, viaB: boolean) {
    await openAAndSettle(store);
    m.armed = true;
    renameEliza(store);
    act(() => { store.dispatch(uiActions.goHome()); });
    if (viaB) {
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
    }
    await waitFor(() => expect(m.stalled).not.toBeNull());
  }

  it('T1: a stalled save shows the notice at 15 s, issues no read and no re-send, and reads once it lands', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const m = stallModel();
    try {
      await stallAndLeave(store, m, true);
      const putsAtStall = castPutsForA();
      const getsBefore = getsA(m.calls);
      const reopenAt = m.calls.length;
      openAt(store as never, 'A');
      await advance(14000);
      expect(hasNotice(store)).toBe(false);
      expect(getsA(m.calls)).toBe(getsBefore);
      await advance(1500);
      expect(hasNotice(store)).toBe(true);
      expect(getsA(m.calls)).toBe(getsBefore);
      expect(castPutsForA()).toBe(putsAtStall);
      await advance(60000);
      expect(getsA(m.calls)).toBe(getsBefore);
      expect(castPutsForA()).toBe(putsAtStall);

      m.armed = false;
      act(() => { m.stalled!.resolve(); });
      await advance(31000);
      expect(m.landedAt).toBeGreaterThanOrEqual(0);
      expect(firstGetAFrom(m.calls, reopenAt)).toBeGreaterThanOrEqual(m.landedAt);
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
      expect(elizaName(store)).toBe('Eliza Vane');
      expect(m.disk.A[0].name).toBe('Eliza Vane');
      expect(hasNotice(store)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('T2: a save the flight gives up on during the backoff is re-sent by the next step', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const m = stallModel();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await stallAndLeave(store, m, true);
      const reopenAt = m.calls.length;
      openAt(store as never, 'A');
      await advance(9000);
      /* the stalled PUT now fails, and so does each of the flight's retries
         (+1 s, +2 s, +4 s): the flight gives up at about 16 s, after the 15 s
         bound expired and before step(1) at 17 s */
      m.armed = false;
      m.failPuts = true;
      act(() => { m.stalled!.reject(new Error('Book state PUT failed (503): down')); });
      await advance(6500); // 15.5 s
      expect(hasNotice(store)).toBe(true);
      await advance(500); // 16 s: given up, kept
      expect(m.landedAt).toBe(-1);
      expect(getsA(m.calls)).toBe(1);
      m.failPuts = false;
      await advance(40000);
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
      /* the kept save went out again (put:A:cast:ok) from step(1)'s re-dispatch */
      const after = m.calls.slice(reopenAt);
      expect(after.indexOf('put:A:cast:ok')).toBeGreaterThanOrEqual(0);
      expect(after.indexOf('put:A:cast:ok')).toBeLessThan(after.indexOf('get:A'));
      expect(m.landedAt).toBeGreaterThanOrEqual(0);
      expect(firstGetAFrom(m.calls, reopenAt)).toBeGreaterThanOrEqual(m.landedAt);
      expect(m.disk.A[0].name).toBe('Eliza Vane');
      expect(elizaName(store)).toBe('Eliza Vane');
    } finally {
      err.mockRestore();
      vi.useRealTimers();
    }
  });

  it('T3: a stalled save on a revisions-only reopen stays silent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const m = stallModel();
    try {
      await stallAndLeave(store, m, false);
      openAt(store as never, 'A');
      await advance(20000);
      expect(hasNotice(store)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('T4: leaving the book cancels the bounded wait and its retries', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const m = stallModel();
    try {
      await stallAndLeave(store, m, true);
      const getsBefore = getsA(m.calls);
      openAt(store as never, 'A');
      /* a toast may auto-dismiss, so watch for it ever appearing */
      let everNotified = false;
      const unsubscribe = store.subscribe(() => { if (hasNotice(store)) everNotified = true; });
      await advance(5000);
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
      await advance(60000);
      unsubscribe();
      expect(everNotified).toBe(false);
      expect(getsA(m.calls)).toBe(getsBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('T4b: leaving during the retry backoff cancels the pending step', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const m = stallModel();
    try {
      await stallAndLeave(store, m, true);
      const getsBefore = getsA(m.calls);
      openAt(store as never, 'A');
      await advance(16000); // bound expired at 15 s; step(1) is due at 17 s
      expect(hasNotice(store)).toBe(true);
      m.armed = false;
      act(() => { m.stalled!.resolve(); });
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
      await advance(60000);
      expect(getsA(m.calls)).toBe(getsBefore);
      expect(hasNotice(store)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Layout — a save made stale elsewhere is refused, and the book re-read (plan 289)', () => {
  const eliza = { id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as Character;
  const isTitlePut = (id: string, req: { slice: string; patch: unknown }) =>
    id === 'A' && req.slice === 'state' && 'title' in (req.patch as object);

  /* The disk model behind both api calls: a GET returns its tokens, a PUT goes
     through its precondition. */
  function wireDisk() {
    const disk = createBookStateDisk();
    disk.seed('A', {
      state: { ...bookStateFor('A', null).state, title: 'T0', notes: null },
      cast: { characters: [eliza] },
    });
    getBookStateMock.mockImplementation(async (id: string) => {
      const b = disk.books.get(id);
      if (!b) return null;
      return bookStateFor(id, revState(id, null, 0, []), {
        state: b.state,
        cast: b.cast,
        manuscriptEdits: b.manuscript,
        changeLog: b.changeLog,
        sliceRevisions: disk.revisions(id),
      });
    });
    /* Through the async serve, so a test's hold takes effect. */
    putBookStateMock.mockImplementation(async (id: string, req: never) => disk.serve(id, req));
    return disk;
  }

  function renderWithLibrary(store: ReturnType<typeof makeStoreWithScopeAndPersistence>) {
    return render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/A/cast']}>
          <Routes>
            <Route path="*" element={<Layout />}>
              <Route path="*" element={<BooksRoute />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
  }

  const savedTitle = (store: ReturnType<typeof makeStoreWithScopeAndPersistence>) =>
    store.getState().bookMeta.saved.A?.title;
  const reads = () => getBookStateMock.mock.calls.filter(([id]) => id === 'A').length;
  const titlePuts = (disk: ReturnType<typeof createBookStateDisk>) =>
    disk.log
      .filter((p) => p.bookId === 'A' && p.slice === 'state' && 'title' in p.patch)
      .map((p) => `${p.outcome} ${String(p.patch.title)}`);

  async function openA(store: ReturnType<typeof makeStoreWithScopeAndPersistence>) {
    openAt(store as never, 'A');
    await waitFor(() => expect(savedTitle(store)).toBeDefined());
    await act(async () => {
      await store.dispatch(flushBookPersistence('A') as never);
    });
  }
  const commit = (store: ReturnType<typeof makeStoreWithScopeAndPersistence>, field: 'title' | 'notes', value: string) =>
    act(() => {
      store.dispatch(bookMetaActions.setDraftField({ field, value }));
      store.dispatch(bookMetaActions.commitDraft({ bookId: 'A' }));
    });
  async function libraryEditTitle(disk: ReturnType<typeof createBookStateDisk>, title: string) {
    libraryEdit.current = { book: { bookId: 'A', title: 'T0' }, patch: { title } };
    fireEvent.click(await screen.findByTestId('library-edit'));
    await waitFor(() => expect(disk.books.get('A')!.state.title).toBe(title));
  }

  it('N5: a kept rename is refused after a Library Edit, the book is re-read in full, and the next edit keeps the new title', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);

      /* Rename to T1 and leave; every attempt answers 503, so the save is kept. */
      disk.failNext(4, isTitlePut);
      commit(store, 'title', 'T1');
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });

      /* Library -> Edit -> T2 lands. */
      await libraryEditTitle(disk, 'T2');

      /* Reopen: the slices are still loaded, so this would be a revisions-only read. */
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      await waitFor(() => expect(savedTitle(store)).toBe('T2'));

      expect(titlePuts(disk)).toEqual(['503 T1', '503 T1', '503 T1', '503 T1', 'ok T2', '409 T1']);
      expect(disk.books.get('A')!.state.title).toBe('T2');
      const stale = store.getState().notifications.toasts.filter((t) => t.dedupeKey === 'book-persist-stale:A');
      expect(stale).toHaveLength(1);
      expect(stale[0].message).toContain('changed elsewhere');

      /* The next book-meta commit sends only the notes the user typed, not T1
         (#3784 review pass 9: typed fields only), so the title stays T2. */
      commit(store, 'notes', 'A note');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(titlePuts(disk)).toHaveLength(6);
      expect(disk.books.get('A')!.state).toMatchObject({ title: 'T2', notes: 'A note' });
      expect(savedTitle(store)).toBe('T2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a Library Edit with no kept save: the reopen reads in full, so a later notes edit keeps the new title (red on main)', async () => {
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    renderWithLibrary(store);
    await openA(store);
    act(() => { store.dispatch(uiActions.goHome()); });

    await libraryEditTitle(disk, 'T2');
    openAt(store as never, 'A');
    await waitFor(() => expect(savedTitle(store)).toBe('T2'));

    commit(store, 'notes', 'A note');
    await waitFor(() => expect(disk.books.get('A')!.state.notes).toBe('A note'));
    expect(disk.books.get('A')!.state.title).toBe('T2');
    expect(titlePuts(disk).at(-1)).toBe('ok T2');
  });

  /* #3784 pass 6, P6-5 — the PUT lands on disk but its response is lost. */
  it('P6-5: a Library Edit whose response is lost still marks the book, so the reopen reads in full', async () => {
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    renderWithLibrary(store);
    await openA(store);
    act(() => { store.dispatch(uiActions.goHome()); });
    putBookStateMock.mockImplementation(async (id: string, req: never) => {
      disk.put(id, req);
      throw new Error('Network error after the write landed');
    });

    libraryEdit.current = { book: { bookId: 'A', title: 'T0' }, patch: { title: 'T2' } };
    fireEvent.click(await screen.findByTestId('library-edit'));
    await waitFor(() => expect(disk.books.get('A')!.state.title).toBe('T2'));
    await waitFor(() => expect(store.getState().bookMeta.needsFullRead?.A).toBe(1));

    putBookStateMock.mockImplementation(async (id: string, req: never) => disk.serve(id, req));
    openAt(store as never, 'A');
    await waitFor(() => expect(savedTitle(store)).toBe('T2'));
    commit(store, 'notes', 'A note');
    await waitFor(() => expect(disk.books.get('A')!.state.notes).toBe('A note'));
    expect(disk.books.get('A')!.state.title).toBe('T2');
  });

  /* #3784 pass 6, P6-2(a) — Account -> Restore from backup rewrites state.json
     behind the slices the open book kept in memory. */
  it('P6-2(a): after Account -> Restore from backup the return to the book reads in full, and a later notes edit keeps the restored title', async () => {
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    restoreBookBackupMock.mockImplementation(async (id: string) => {
      disk.write(id, 'state', { ...disk.books.get(id)!.state, title: 'Restored' });
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const lib = { authors: [{ name: 'Della Renwick', series: [{ name: 'Standalones', books: [{ bookId: 'A', title: 'T0', author: 'Della Renwick', series: 'Standalones', isStandalone: true, status: 'cast_pending', tags: [] }] }] }] };
    vi.mocked(api.getLibrary).mockResolvedValue(lib as never);
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(uiActions.goHome()); });

      const account = render(
        <Provider store={store}>
          <MemoryRouter>
            <AccountView />
          </MemoryRouter>
        </Provider>,
      );
      fireEvent.change(await account.findByTestId('account-backup-book-picker'), { target: { value: 'A' } });
      fireEvent.click(await account.findByRole('button', { name: /^restore the snapshot/i }));
      await waitFor(() => expect(restoreBookBackupMock).toHaveBeenCalledWith('A', '20260101-000000.json'));
      await waitFor(() => expect(store.getState().bookMeta.needsFullRead?.A).toBe(1));
      account.unmount();

      openAt(store as never, 'A');
      await waitFor(() => expect(savedTitle(store)).toBe('Restored'));
      commit(store, 'notes', 'A note');
      await waitFor(() => expect(disk.books.get('A')!.state.notes).toBe('A note'));
      expect(disk.books.get('A')!.state.title).toBe('Restored');
    } finally {
      vi.mocked(api.getLibrary).mockResolvedValue({ authors: [] } as never);
      confirm.mockRestore();
    }
  });

  it('D2: a stale refusal while the book is open re-reads it in full at once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      const readsBefore = reads();

      /* Another tab renames the book; this tab's rename fails once, and its
         retry carries the base it was built against. */
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Elsewhere' });
      disk.failNext(1, isTitlePut);
      commit(store, 'title', 'T1');
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });

      await waitFor(() => expect(savedTitle(store)).toBe('Elsewhere'));
      expect(reads()).toBe(readsBefore + 1);
      expect(titlePuts(disk)).toEqual(['503 T1', '409 T1']);
      expect(store.getState().bookMeta.needsFullRead?.A).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('D6: a revisions-only read does not refresh the base a retry carries', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(uiActions.goHome()); });

      /* Disk moves while the book is closed; the reopen reads revisions only. */
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Elsewhere' });
      const readsBefore = reads();
      openAt(store as never, 'A');
      await waitFor(() => expect(reads()).toBe(readsBefore + 1));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(savedTitle(store)).toBe('T0');

      /* So the retry still carries the base from the first full read, and is refused. */
      disk.failNext(1, isTitlePut);
      commit(store, 'title', 'T1');
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(titlePuts(disk)).toEqual(['503 T1', '409 T1']);
      expect(disk.books.get('A')!.state.title).toBe('Elsewhere');
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P1 (review pass 8) — a title refused as stale stays in `saved` until
     the re-read hydrates it, so a notes commit made before then must not send
     it back without a base. The commit does not wait for the read: it sends
     only the field the user typed, so the notes land while the read is still
     out and the outside title stays (review pass 9). */
  it('P1: a commit made before the stale re-read lands sends only its notes, and keeps the outside title', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      let releaseRead!: () => void;
      const gate = new Promise<void>((r) => (releaseRead = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        await gate;
        return read(id);
      });

      disk.failNext(1, isTitlePut);
      commit(store, 'title', 'Mine');
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Theirs' });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(titlePuts(disk)).toEqual(['503 Mine', '409 Mine']);

      commit(store, 'notes', 'A note');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(disk.books.get('A')!.state.title).toBe('Theirs');

      releaseRead();
      await waitFor(() => expect(disk.books.get('A')!.state.notes).toBe('A note'));
      expect(disk.books.get('A')!.state.title).toBe('Theirs');
      expect(store.getState().bookMeta.saved.A).toMatchObject({ title: 'Theirs', notes: 'A note' });
      expect(store.getState().notifications.toasts.filter((t) => t.dedupeKey === 'book-persist-stale:A')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P2 (review pass 8) — a title commit and confirmCast share a send that
     is given up on inside the re-open's flush. The commit is rolled back; the
     kept castConfirmed carries a base, so the read keeps it for the server to
     judge, and the book's next flush lands it. */
  it('P2: a based castConfirmed kept by a give-up inside the reopen flush survives the full read and lands', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    disk.write('A', 'state', { ...disk.books.get('A')!.state, castConfirmed: false });
    disk.seed('B', { state: { ...bookStateFor('B', null).state }, cast: { characters: [eliza] } });
    const isStatePutA = (id: string, req: { slice: string }) => id === 'A' && req.slice === 'state';
    try {
      renderWithLibrary(store);
      await openA(store);
      disk.failNext(4, isStatePutA);
      commit(store, 'title', 'X');
      act(() => { store.dispatch({ type: 'ui/confirmCast' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      act(() => { store.dispatch(uiActions.goHome()); });
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
      const statePuts = disk.log.filter((p) => p.bookId === 'A' && p.slice === 'state');
      expect(statePuts.slice(0, 4).map((p) => p.outcome)).toEqual(['503', '503', '503', '503']);
      expect(store.getState().notifications.toasts.map((t) => t.dedupeKey)).toContain('book-meta-persist-failed');

      /* The kept castConfirmed goes with the book's next send, leaving it at the latest. */
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(disk.books.get('A')!.state.castConfirmed).toBe(true);
      expect(disk.books.get('A')!.state.title).toBe('T0');
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P9-1 (review pass 9) — the author that rode a title refused as stale
     is not refused itself. It lands before the re-read, so the read shows it,
     and a later notes commit sends only the notes, leaving it on disk. */
  it('P9-1: a field that rode a stale-refused save is shown after the re-read, and a later commit keeps it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      disk.failNext(1, isTitlePut);
      act(() => {
        store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Mine' }));
        store.dispatch(bookMetaActions.setDraftField({ field: 'author', value: 'New Author' }));
        store.dispatch(bookMetaActions.commitDraft({ bookId: 'A' }));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Theirs' });
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      await waitFor(() => expect(store.getState().bookMeta.needsFullRead?.A ?? 0).toBe(0));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(store.getState().bookMeta.saved.A?.author).toBe(disk.books.get('A')!.state.author);

      commit(store, 'notes', 'A note');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(disk.books.get('A')!.state).toMatchObject({ title: 'Theirs', author: 'New Author', notes: 'A note' });
      expect(store.getState().bookMeta.saved.A).toMatchObject({ title: 'Theirs', author: 'New Author' });
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P9-2 (review pass 9) — a second mark while the re-read is in flight
     (Account's restore, the language guard, a cast save refused as stale) must
     not lose a details commit made after the stale refusal. */
  it('P9-2: a second mark while the re-read is in flight loses no notes commit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      let releaseRead!: () => void;
      const gate = new Promise<void>((r) => (releaseRead = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        await gate;
        return read(id);
      });
      disk.failNext(1, isTitlePut);
      commit(store, 'title', 'Mine');
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Theirs' });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      commit(store, 'notes', 'A note');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      releaseRead();
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      await waitFor(() => expect(store.getState().bookMeta.needsFullRead?.A ?? 0).toBe(0));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(disk.books.get('A')!.state).toMatchObject({ title: 'Theirs', notes: 'A note' });
      expect(store.getState().bookMeta.saved.A?.notes).toBe('A note');
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 PB (review pass 10) — the re-read a stale refusal asks for is a
     re-read of the book the user is editing: it refreshes `saved` and keeps
     the draft (#2230, #3754). */
  it('PB-1: uncommitted typing survives the re-read a stale refusal triggers, and the outside write shows in saved', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      disk.failNext(1, isTitlePut);
      commit(store, 'title', 'Mine');
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Theirs' });

      /* The user is typing notes; nothing is committed yet. */
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'half-typed' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      await waitFor(() => expect(savedTitle(store)).toBe('Theirs'));

      expect(titlePuts(disk)).toEqual(['503 Mine', '409 Mine']);
      expect(store.getState().bookMeta.draft).toEqual({ notes: 'half-typed' });
      expect(selectEffectiveMeta(store.getState() as never, 'A')).toMatchObject({ title: 'Theirs', notes: 'half-typed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('PB-2: a draft restored by a refused follow-up survives the stale re-read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      disk.failNext(1, isTitlePut);
      act(() => {
        store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Mine' }));
        store.dispatch(bookMetaActions.setDraftField({ field: 'author', value: 'New Author' }));
        store.dispatch(bookMetaActions.commitDraft({ bookId: 'A' }));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Theirs' });
      disk.refuseNext(
        'book_busy',
        (id, req) =>
          id === 'A' && req.slice === 'state' && 'author' in (req.patch as object) && !('title' in (req.patch as object)),
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      await waitFor(() => expect(savedTitle(store)).toBe('Theirs'));

      const keys = store.getState().notifications.toasts.map((t) => t.dedupeKey);
      expect(keys).toContain('book-meta-persist-failed');
      /* The refused title is not restored; the author the user still wants is. */
      expect(store.getState().bookMeta.draft).toEqual({ author: 'New Author' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('PB-3: a field both in the draft and changed outside shows the typing, over the outside value in saved', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      disk.failNext(1, isTitlePut);
      commit(store, 'title', 'Mine');
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Theirs' });
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Typing' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      await waitFor(() => expect(savedTitle(store)).toBe('Theirs'));

      expect(store.getState().bookMeta.draft).toEqual({ title: 'Typing' });
      expect(selectEffectiveMeta(store.getState() as never, 'A')?.title).toBe('Typing');
    } finally {
      vi.useRealTimers();
    }
  });

  it('PB-5: typing kept across a trip to the library survives the full read a Library Edit asks for (#3754)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'half-typed' })); });
      act(() => { store.dispatch(uiActions.goHome()); });
      await libraryEditTitle(disk, 'T2');

      openAt(store as never, 'A');
      await waitFor(() => expect(savedTitle(store)).toBe('T2'));
      expect(store.getState().bookMeta.draft).toEqual({ notes: 'half-typed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('PB-4 (control): opening a different book still clears the draft', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    disk.seed('B', { state: { ...bookStateFor('B', null).state, notes: null }, cast: { characters: [eliza] } });
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'for A' })); });
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().bookMeta.saved.B?.title).toBe('Book B'));
      expect(store.getState().bookMeta.draft).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 (review pass 11, owner decision) — typing on a book reopened from
     another book, before that book's first full read lands, is typing on the
     open book: the read keeps it, as every read of the open book does. */
  it('P11-3: typing between reopening a book and its first full read survives that read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    disk.seed('B', { state: { ...bookStateFor('B', null).state, notes: null }, cast: { characters: [eliza] } });
    try {
      renderWithLibrary(store);
      await openA(store);
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().bookMeta.saved.B?.title).toBe('Book B'));

      let releaseRead!: () => void;
      const gate = new Promise<void>((r) => (releaseRead = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        if (id === 'A') await gate;
        return read(id);
      });
      /* Another tab wrote A's notes while the user was on B. */
      disk.write('A', 'state', { ...disk.books.get('A')!.state, notes: 'on disk' });
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      /* saved.A is still the first visit's, so the editor is up. */
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'typed before read' })); });
      releaseRead();
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('on disk'));

      expect(store.getState().bookMeta.draft).toEqual({ title: 'typed before read' });
      expect(selectEffectiveMeta(store.getState() as never, 'A')).toMatchObject({
        title: 'typed before read',
        notes: 'on disk',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  /* The same for a book's first full read of the session: the library entry
     seeds `saved` until it lands, so the editor is already up. */
  it("P11-3: typing before a book's first full read of the session survives that read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'From disk' });
    /* The entry carries the manuscript id, as the server's does (#3784 P12-2). */
    const lib = { authors: [{ name: 'Della Renwick', series: [{ name: 'Standalones', books: [{ bookId: 'A', manuscriptId: 'mns_A', title: 'T0', author: 'Della Renwick', series: 'Standalones', isStandalone: true, status: 'complete', tags: [] }] }] }] };
    vi.mocked(api.getLibrary).mockResolvedValue(lib as never);
    let releaseRead!: () => void;
    const gate = new Promise<void>((r) => (releaseRead = r));
    const read = getBookStateMock.getMockImplementation()!;
    getBookStateMock.mockImplementation(async (id: string) => {
      if (id === 'A') await gate;
      return read(id);
    });
    try {
      renderWithLibrary(store);
      await waitFor(() => expect(store.getState().library.books.length).toBe(1));
      act(() => { store.dispatch(uiActions.openBook({ id: 'A', status: 'complete' })); });
      await waitFor(() => expect(savedTitle(store)).toBe('T0'));
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'typed before read' })); });
      releaseRead();
      await waitFor(() => expect(savedTitle(store)).toBe('From disk'));

      expect(store.getState().bookMeta.draft).toEqual({ notes: 'typed before read' });
    } finally {
      vi.mocked(api.getLibrary).mockResolvedValue({ authors: [] } as never);
      vi.useRealTimers();
    }
  });

  /* #3784 P11-2 (review pass 11) — a details commit whose PUT is still out
     when a re-read of the same book lands. The read rebases the commit's
     snapshot instead of dropping it, so a failed save still restores the
     typing (#2230), and the rollback reverts to the read, keeping the outside
     write it brought. */
  it('P11-2: a commit in flight across a same-book re-read keeps its typing when the save then fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      let releaseRead!: () => void;
      const gate = new Promise<void>((r) => (releaseRead = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        if (id === 'A') await gate;
        return read(id);
      });
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });

      const releasePut = disk.hold((id, req) => id === 'A' && req.slice === 'state');
      disk.refuseNext('book_busy', (id, req) => id === 'A' && req.slice === 'state');
      commit(store, 'notes', 'Mine');
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });

      /* Another tab renames the book; the re-read brings it. */
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Theirs' });
      releaseRead();
      await waitFor(() => expect(savedTitle(store)).toBe('Theirs'));

      releasePut();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      const keys = store.getState().notifications.toasts.map((t) => t.dedupeKey);
      expect(keys).toContain('book-meta-persist-failed');
      expect(disk.log.filter((p) => p.bookId === 'A' && p.slice === 'state').map((p) => p.patch)).toEqual([
        { notes: 'Mine' },
      ]);
      expect(store.getState().bookMeta.draft).toEqual({ notes: 'Mine' });
      expect(store.getState().bookMeta.saved.A).toMatchObject({ title: 'Theirs', notes: null });
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3827 N1 (review pass 2) — a full read processed BEFORE a details PUT's 200
     hydrated `saved` from before the landing. The title the user just saved
     must not revert on screen when the 200 arrives (plan 289 C4). */
  it('#3827 N1: a full read processed before the title PUT landed does not revert the saved title', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      let releaseRead!: () => void;
      const gate = new Promise<void>((r) => (releaseRead = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        if (id === 'A') await gate;
        return read(id);
      });
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });

      const releasePut = disk.hold((id, req) => id === 'A' && req.slice === 'state');
      commit(store, 'title', 'T1');
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });

      /* The read is processed first: disk still holds T0 (the PUT is held). */
      releaseRead();
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(savedTitle(store)).toBe('T1');

      releasePut();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(disk.books.get('A')!.state.title).toBe('T1');
      expect(savedTitle(store)).toBe('T1');
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3827 T1(a) — the read snapshots disk when it is issued, then is released
     after the title's 200: the landing wins over a read stamped before it, via
     the `landedFields` Layout passes to the hydrate. */
  it('#3827 T1: a read issued before the title PUT landed and processed after it keeps the landed title', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      let releaseRead!: () => void;
      const gate = new Promise<void>((r) => (releaseRead = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        if (id !== 'A') return read(id);
        const snapshot = await read(id);
        await gate;
        return snapshot;
      });
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });

      commit(store, 'title', 'T1');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(disk.books.get('A')!.state.title).toBe('T1');

      releaseRead();
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(savedTitle(store)).toBe('T1');
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3827 T1(c) — the guard holds only against reads stamped BEFORE the landing:
     a later read that carries an outside rename shows it. */
  it('#3827 T1: a read stamped after the title landed shows an outside rename', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      commit(store, 'title', 'T1');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(disk.books.get('A')!.state.title).toBe('T1');

      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Outside' });
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      await waitFor(() => expect(savedTitle(store)).toBe('Outside'));
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P11-1 (review pass 11) — a book id is its author/series/title slug,
     so deleting a book and importing one with the same slug reuses its id.
     The new book is a different manuscript: the old book's unsaved typing
     must not show on it, or be saved into it. */
  it('P11-1: a draft typed on a deleted book does not carry into a book re-imported under its id', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'old book note' })); });
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });

      /* BooksRoute's onDeleteBook, after api.deleteBook resolved. */
      disk.remove('A');
      act(() => {
        store.dispatch(revisionsActions.forgetBook('A'));
        store.dispatch(dropRetainedSaves('A'));
        store.dispatch(uiActions.clearPreviewForBook('A'));
      });
      /* An import whose slug is A's: a new manuscript, under the same id. */
      disk.reimport('A', {
        state: { ...bookStateFor('A', null).state, manuscriptId: 'mns_A2', title: 'T0', notes: 'fresh import notes' },
        cast: { characters: [eliza] },
      });
      act(() => {
        store.dispatch(
          manuscriptSlice.actions.uploadComplete({
            manuscriptId: 'mns_A2',
            title: 'T0',
            format: 'plaintext',
            wordCount: 0,
            sourceText: '',
          } as never),
        );
      });

      openAt(store as never, 'A');
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('fresh import notes'));
      expect(store.getState().bookMeta.draft).toBeNull();

      /* Save writes nothing of the old book. */
      act(() => { store.dispatch(bookMetaActions.commitDraft({ bookId: 'A' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(disk.books.get('A')!.state.notes).toBe('fresh import notes');
      expect(disk.log.filter((p) => p.bookId === 'A' && 'notes' in p.patch)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P11-1 — the same, when the re-import happens in another tab while
     a visit's read has not landed, so the last read Layout saw is of another
     book. The book's own last-read manuscript still decides. */
  it('P11-1: a re-import in another tab during a visit whose read failed does not inherit the draft', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    disk.seed('B', { state: { ...bookStateFor('B', null).state, notes: null }, cast: { characters: [eliza] } });
    try {
      renderWithLibrary(store);
      await openA(store);
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().bookMeta.saved.B?.title).toBe('Book B'));

      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        if (id === 'A') throw new Error('Network error');
        return read(id);
      });
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      /* saved.A is still the first visit's, so the editor is up. */
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'old book note' })); });

      /* Another tab deletes A and imports a book with A's slug. */
      disk.reimport('A', {
        state: { ...bookStateFor('A', null).state, manuscriptId: 'mns_A2', title: 'T0', notes: 'fresh import notes' },
        cast: { characters: [eliza] },
      });
      getBookStateMock.mockImplementation(read);
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('fresh import notes'));
      expect(store.getState().bookMeta.draft).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P11-1 (control) — a re-parse or a manuscript replace keeps the
     book's manuscript id (the server pins that in book-state.reparse and
     book-state.replace-manuscript), so it is still the same book: the typing
     survives the re-read that follows it. */
  it('P11-1 (control): typing survives the re-read of a re-parsed book', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'half-typed' })); });
      disk.reparse('A');
      disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'Reparsed' });
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      await waitFor(() => expect(savedTitle(store)).toBe('Reparsed'));
      expect(store.getState().bookMeta.draft).toEqual({ notes: 'half-typed' });
    } finally {
      vi.useRealTimers();
    }
  });

  /* Library -> Delete of A, through BooksRoute's real `onDeleteBook`. */
  async function libraryDeleteA(disk: ReturnType<typeof createBookStateDisk>) {
    deleteBookMock.mockImplementation(async (id: string) => {
      disk.remove(id);
    });
    libraryEdit.current = { book: { bookId: 'A', title: 'T0' }, patch: {} };
    fireEvent.click(await screen.findByTestId('library-delete'));
    await waitFor(() => expect(deleteBookMock).toHaveBeenCalledWith('A'));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  }

  /* #3784 P12-1 (review pass 12) — A's own portable bundle, re-imported after
     A was deleted, keeps both of A's ids (`placeFresh` keeps a free bookId
     and manuscriptId), so the manuscript check cannot tell it is a new book.
     Deleting the book clears the draft typed on it instead. */
  it('P12-1: a draft typed on a deleted book does not carry into its re-import from a bundle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'old book note' })); });
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });

      await libraryDeleteA(disk);
      /* The bundle import: same bookId, same manuscriptId. */
      disk.reimport('A', {
        state: { ...bookStateFor('A', null).state, title: 'T0', notes: 'bundle notes' },
        cast: { characters: [eliza] },
      });
      /* Something marks A for a full read (a Library Edit, say). */
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      openAt(store as never, 'A');
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('bundle notes'));
      expect(store.getState().bookMeta.draft).toBeNull();

      /* Save writes nothing of the old book. */
      act(() => { store.dispatch(bookMetaActions.commitDraft({ bookId: 'A' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(disk.books.get('A')!.state.notes).toBe('bundle notes');
      expect(disk.log.filter((p) => p.bookId === 'A' && 'notes' in p.patch)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P12-1 (control) — deleting a different book leaves the draft typed
     on A alone: A -> Library -> A keeps the typing (#3754). */
  it('P12-1 (control): deleting another book keeps the draft typed on the open one', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    disk.seed('B', { state: { ...bookStateFor('B', null).state, notes: null }, cast: { characters: [eliza] } });
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'mine' })); });
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });

      deleteBookMock.mockImplementation(async (id: string) => {
        disk.remove(id);
      });
      libraryEdit.current = { book: { bookId: 'B', title: 'Book B' }, patch: {} };
      fireEvent.click(await screen.findByTestId('library-delete'));
      await waitFor(() => expect(deleteBookMock).toHaveBeenCalledWith('B'));
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });

      expect(store.getState().bookMeta.draft).toEqual({ notes: 'mine' });
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(store.getState().bookMeta.draft).toEqual({ notes: 'mine' });
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P12-1 — the same for a commit's rollback snapshot. A details save
     given up on after the user left is kept, with its snapshot; the delete
     drops the save, and must drop the snapshot too, or the re-import's next
     commit folds the old book's notes into its own PUT. */
  it("P12-1: a kept details save's snapshot of a deleted book does not ride into its re-import's next save", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      disk.failNext(4, (id, req) => id === 'A' && req.slice === 'state');
      commit(store, 'notes', 'old book note');
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
      expect(store.getState().bookMeta.lastCommitted?.A).toBeDefined();

      await libraryDeleteA(disk);
      expect(store.getState().bookMeta.lastCommitted?.A).toBeUndefined();
      disk.reimport('A', {
        state: { ...bookStateFor('A', null).state, title: 'T0', notes: 'bundle notes' },
        cast: { characters: [eliza] },
      });
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      openAt(store as never, 'A');
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('bundle notes'));

      commit(store, 'title', 'New title');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(disk.books.get('A')!.state).toMatchObject({ title: 'New title', notes: 'bundle notes' });
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 P12-2 (review pass 12) — a book whose first full read has not
     landed shows the library entry's details, so the user can type on it
     before any read records its manuscript. */
  const libWithA = {
    authors: [
      {
        name: 'Della Renwick',
        series: [
          {
            name: 'Standalones',
            books: [
              {
                bookId: 'A',
                manuscriptId: 'mns_A',
                title: 'T0',
                author: 'Della Renwick',
                series: 'Standalones',
                isStandalone: true,
                status: 'complete',
                tags: [],
              },
            ],
          },
        ],
      },
    ],
  };

  /* Same tab: the user leaves before the read lands, deletes A, and imports a
     book under its slug. The delete clears the draft (P12-1). */
  it('P12-2: typing on library-seeded details is not inherited by a re-import made in this tab', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    vi.mocked(api.getLibrary).mockResolvedValue(libWithA as never);
    const read = getBookStateMock.getMockImplementation()!;
    getBookStateMock.mockImplementation(async (id: string) => {
      if (id === 'A') return new Promise(() => {});
      return read(id);
    });
    try {
      renderWithLibrary(store);
      await waitFor(() => expect(store.getState().library.books.length).toBe(1));
      act(() => { store.dispatch(uiActions.openBook({ id: 'A', status: 'complete' })); });
      await waitFor(() => expect(savedTitle(store)).toBe('T0'));
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'old book note' })); });
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });

      await libraryDeleteA(disk);
      disk.reimport('A', {
        state: { ...bookStateFor('A', null).state, manuscriptId: 'mns_A2', title: 'T0', notes: 'fresh import notes' },
        cast: { characters: [eliza] },
      });
      act(() => {
        store.dispatch(
          manuscriptSlice.actions.uploadComplete({
            manuscriptId: 'mns_A2',
            title: 'T0',
            format: 'plaintext',
            wordCount: 0,
            sourceText: '',
          } as never),
        );
      });
      getBookStateMock.mockImplementation(read);
      openAt(store as never, 'A');
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('fresh import notes'));
      expect(store.getState().bookMeta.draft).toBeNull();

      act(() => { store.dispatch(bookMetaActions.commitDraft({ bookId: 'A' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(disk.books.get('A')!.state.notes).toBe('fresh import notes');
    } finally {
      vi.mocked(api.getLibrary).mockResolvedValue({ authors: [] } as never);
      vi.useRealTimers();
    }
  });

  /* Another tab: it deletes A and imports a book under its slug while A's
     first read of the session is out. The library entry's manuscript id is
     what the read is checked against. */
  it('P12-2: typing on library-seeded details is not inherited by a re-import made in another tab', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    vi.mocked(api.getLibrary).mockResolvedValue(libWithA as never);
    let releaseRead!: () => void;
    const gate = new Promise<void>((r) => (releaseRead = r));
    const read = getBookStateMock.getMockImplementation()!;
    getBookStateMock.mockImplementation(async (id: string) => {
      if (id === 'A') await gate;
      return read(id);
    });
    try {
      renderWithLibrary(store);
      await waitFor(() => expect(store.getState().library.books.length).toBe(1));
      act(() => { store.dispatch(uiActions.openBook({ id: 'A', status: 'complete' })); });
      await waitFor(() => expect(savedTitle(store)).toBe('T0'));
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'old book note' })); });

      disk.remove('A');
      disk.reimport('A', {
        state: { ...bookStateFor('A', null).state, manuscriptId: 'mns_A2', title: 'T0', notes: 'fresh import notes' },
        cast: { characters: [eliza] },
      });
      releaseRead();
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('fresh import notes'));
      expect(store.getState().bookMeta.draft).toBeNull();
    } finally {
      vi.mocked(api.getLibrary).mockResolvedValue({ authors: [] } as never);
      vi.useRealTimers();
    }
  });

  /* #3784 P12-3 (review pass 12; pre-existing on main) — a bundle import
     touches no slice, so after a delete they still hold the deleted book
     under its id, and the reopen read only revisions: the screen kept showing
     the deleted book. The delete marks the book for a full read, so the
     reopen reads it in full and shows the bundle's cast once that read lands.
     This pins only the mark. The delete also resets the slices when they
     hold the book (#3841), so a cast write before the read lands cannot put
     the deleted roster back. */
  it("P12-3: a book re-imported from its bundle after a delete is read in full on reopen", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    const castOnDisk = () =>
      (disk.books.get('A')!.cast?.characters as Array<{ name: string }> | undefined)?.map((c) => c.name);
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });

      await libraryDeleteA(disk);
      expect(store.getState().bookMeta.needsFullRead?.A ?? 0).toBeGreaterThan(0);
      disk.reimport('A', {
        state: { ...bookStateFor('A', null).state, title: 'T0', notes: 'bundle notes' },
        cast: { characters: [{ ...eliza, name: 'Bundle Eliza' }] },
      });

      const before = reads();
      openAt(store as never, 'A');
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('bundle notes'));
      expect(reads()).toBe(before + 1);
      expect(store.getState().cast.characters.map((c) => c.name)).toEqual(['Bundle Eliza']);
      expect(castOnDisk()).toEqual(['Bundle Eliza']);
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 pass 12, C1 — after a re-import under the same id the book's record
     moves to the new manuscript, so typing on the new book survives its next
     full read. */
  it('P12 C1: typing on a re-imported book survives its next full read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });

      await libraryDeleteA(disk);
      disk.reimport('A', {
        state: { ...bookStateFor('A', null).state, manuscriptId: 'mns_A2', title: 'T0', notes: 'fresh' },
        cast: { characters: [eliza] },
      });
      act(() => {
        store.dispatch(
          manuscriptSlice.actions.uploadComplete({
            manuscriptId: 'mns_A2',
            title: 'T0',
            format: 'plaintext',
            wordCount: 0,
            sourceText: '',
          } as never),
        );
      });
      openAt(store as never, 'A');
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('fresh'));

      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'typing on new' })); });
      disk.write('A', 'state', { ...disk.books.get('A')!.state, notes: 'outside' });
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('outside'));
      expect(store.getState().bookMeta.draft).toEqual({ title: 'typing on new' });
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3784 pass 12, C1 — the first full read of a book opened after another
     book was read keeps the typing too, not only the session's first read.
     The library entry here has no manuscript id (the field is optional), so
     the book has no record when its read lands. */
  it('P12 C1: typing before the first full read of a book opened after another book survives it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    disk.seed('B', { state: { ...bookStateFor('B', null).state, notes: null }, cast: { characters: [eliza] } });
    disk.write('A', 'state', { ...disk.books.get('A')!.state, title: 'From disk' });
    const lib = { authors: [{ name: 'Della Renwick', series: [{ name: 'Standalones', books: [{ bookId: 'A', title: 'T0', author: 'Della Renwick', series: 'Standalones', isStandalone: true, status: 'complete', tags: [] }] }] }] };
    vi.mocked(api.getLibrary).mockResolvedValue(lib as never);
    try {
      renderWithLibrary(store);
      await waitFor(() => expect(store.getState().library.books.length).toBe(1));
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().bookMeta.saved.B?.title).toBe('Book B'));

      let releaseRead!: () => void;
      const gate = new Promise<void>((r) => (releaseRead = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        if (id === 'A') await gate;
        return read(id);
      });
      act(() => { store.dispatch(uiActions.openBook({ id: 'A', status: 'complete' })); });
      await waitFor(() => expect(savedTitle(store)).toBe('T0'));
      act(() => { store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'typed before read' })); });
      releaseRead();
      await waitFor(() => expect(savedTitle(store)).toBe('From disk'));
      expect(store.getState().bookMeta.draft).toEqual({ notes: 'typed before read' });
    } finally {
      vi.mocked(api.getLibrary).mockResolvedValue({ authors: [] } as never);
      vi.useRealTimers();
    }
  });

  /* #3784 review pass 13, R1 — Confirm's voice match runs once per visit. A
     later full-read mark (the language guard's Save, a stale refusal) must not
     run it again over the voice the user picked after it applied. Whether the
     match may replace a locked voice at all is #3842. */
  it('P13 R1: a mark after Confirm\'s voice match applied does not run it again over the user\'s voice', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    matchVoicesMock.mockResolvedValue({
      matches: [{ characterId: 'eliza', candidates: [{ voiceId: 'auto-voice', fromBookId: 'Z', fromCharacterId: 'z', fromBookTitle: 'Zed', score: 0.9, factors: [] }] }],
    } as never);
    const voiceOnDisk = () => disk.books.get('A')!.cast!.characters[0] as { voiceId?: string; voiceState?: string };
    try {
      renderWithLibrary(store);
      await openA(store);
      await waitFor(() => expect(store.getState().cast.characters[0]?.voiceId).toBe('auto-voice'));
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      const c = store.getState().cast.characters[0];
      act(() => { store.dispatch(castActions.updateCharacter({ ...c, voiceId: 'user-voice', voiceState: 'locked' } as never)); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(voiceOnDisk()).toMatchObject({ voiceId: 'user-voice', voiceState: 'locked' });

      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(store.getState().ui.stage.kind).toBe('confirm');
      expect(matchVoicesMock).toHaveBeenCalledTimes(1);
      expect(store.getState().cast.characters[0]).toMatchObject({ voiceId: 'user-voice', voiceState: 'locked' });
      expect(voiceOnDisk()).toMatchObject({ voiceId: 'user-voice', voiceState: 'locked' });
    } finally {
      vi.useRealTimers();
    }
  });

  /* #3916 — a marked full read on Confirm must not put the pre-match roster over
     a voice match this tab applied (and queued to disk) while the read was out. */
  describe('#3916: Layout full read keeps a cast written while it was out', () => {
    const matched = {
      matches: [{ characterId: 'eliza', candidates: [{ voiceId: 'auto-voice', fromBookId: 'Z', fromCharacterId: 'z', fromBookTitle: 'Zed', score: 0.9, factors: [] }] }],
    };
    const voiceOnDisk = (disk: ReturnType<typeof createBookStateDisk>) =>
      (disk.books.get('A')!.cast!.characters[0] as { voiceId?: string }).voiceId;
    function holdReads(): () => void {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        if (id === 'A') await gate;
        return read(id);
      });
      return release;
    }
    /* Like holdReads, but the answer is disk AS OF THE ISSUE: a GET that read
       disk before the match's PUT landed, and is processed after it. */
    function holdReadsAtIssue(): () => void {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        const snapshot = await read(id);
        if (id === 'A') await gate;
        return snapshot;
      });
      return release;
    }
    function holdMatch(): () => void {
      let answer!: () => void;
      matchVoicesMock.mockReturnValue(new Promise((r) => (answer = () => r(matched))));
      return answer;
    }

    it('L1: after a Library Edit mark, the reopen match applies while the full read is held', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const store = makeStoreWithScopeAndPersistence();
      const disk = wireDisk();
      try {
        renderWithLibrary(store);
        await openA(store);
        act(() => { store.dispatch(uiActions.goHome()); });
        await act(async () => { await vi.advanceTimersByTimeAsync(600); });
        act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
        matchVoicesMock.mockClear();
        const answer = holdMatch();
        const releaseRead = holdReads();
        openAt(store as never, 'A');
        await waitFor(() => expect(matchVoicesMock).toHaveBeenCalledTimes(1));
        await act(async () => { answer(); await vi.advanceTimersByTimeAsync(100); });
        expect(store.getState().cast.characters[0]?.voiceId).toBe('auto-voice');
        releaseRead();
        await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
        expect(store.getState().ui.stage.kind).toBe('confirm');
        expect(store.getState().cast.characters[0]?.voiceId).toBe('auto-voice');
        expect(voiceOnDisk(disk)).toBe('auto-voice');
      } finally {
        vi.useRealTimers();
      }
    });

    it('L3: a match whose PUT landed before the held full read answered survives that read', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const store = makeStoreWithScopeAndPersistence();
      const disk = wireDisk();
      try {
        renderWithLibrary(store);
        await openA(store);
        act(() => { store.dispatch(uiActions.goHome()); });
        await act(async () => { await vi.advanceTimersByTimeAsync(600); });
        act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
        matchVoicesMock.mockClear();
        const answer = holdMatch();
        const releaseRead = holdReadsAtIssue();
        openAt(store as never, 'A');
        await waitFor(() => expect(matchVoicesMock).toHaveBeenCalledTimes(1));
        await act(async () => { answer(); await vi.advanceTimersByTimeAsync(2000); });
        expect(voiceOnDisk(disk)).toBe('auto-voice');
        releaseRead();
        await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
        expect(store.getState().ui.stage.kind).toBe('confirm');
        expect(store.getState().cast.characters[0]?.voiceId).toBe('auto-voice');
        expect(voiceOnDisk(disk)).toBe('auto-voice');
      } finally {
        vi.useRealTimers();
      }
    });

    it('L2: a mark made while the entry match is still out, then the match applies and the read lands', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const store = makeStoreWithScopeAndPersistence();
      const disk = wireDisk();
      const answer = holdMatch();
      try {
        renderWithLibrary(store);
        await openA(store);
        await waitFor(() => expect(matchVoicesMock).toHaveBeenCalledTimes(1));
        const releaseRead = holdReads();
        act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
        await act(async () => { answer(); await vi.advanceTimersByTimeAsync(100); });
        expect(store.getState().cast.characters[0]?.voiceId).toBe('auto-voice');
        releaseRead();
        await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
        expect(store.getState().cast.characters[0]?.voiceId).toBe('auto-voice');
        expect(voiceOnDisk(disk)).toBe('auto-voice');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /* #3841 (review pass 13, P13-2; pass 14 confirmed) — the delete's mark is not
     enough on its own: a full read of the deleted book (a 404) uses it up, and
     until a reopen's read lands the slices still hold the deleted book, so a
     cast write in that window puts its roster over the bundle's. The delete
     resets the per-book slices when they hold the book. */
  const bundle = () => ({
    state: { ...bookStateFor('A', null).state, title: 'T0', notes: 'bundle notes' },
    cast: { characters: [{ ...eliza, name: 'Bundle Eliza' }] },
  });
  const castOnDisk3841 = (disk: ReturnType<typeof createBookStateDisk>) =>
    (disk.books.get('A')!.cast?.characters as Array<{ name: string }> | undefined)?.map((c) => c.name);
  /* Cast writes to A after `from` (the log holds the pre-delete session too). */
  const elizaCastPuts = (disk: ReturnType<typeof createBookStateDisk>, from: number) =>
    disk.log.slice(from).filter(
      (p) =>
        p.bookId === 'A' &&
        p.slice === 'cast' &&
        JSON.stringify(p.patch).includes('"name":"Eliza"'),
    );

  it('#3841 R2a: a 404 read of the deleted book does not leave its roster to come back on the re-import', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });

      await libraryDeleteA(disk);
      const logFrom = disk.log.length;
      /* Not re-imported yet: this read answers 404 and uses the mark up. */
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      act(() => { store.dispatch(uiActions.goHome()); });
      disk.reimport('A', bundle());
      openAt(store as never, 'A');
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('bundle notes'));
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

      expect(store.getState().cast.characters.map((c) => c.name)).toEqual(['Bundle Eliza']);
      expect(castOnDisk3841(disk)).toEqual(['Bundle Eliza']);
      expect(elizaCastPuts(disk, logFrom)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('#3841 R2b: a read of the deleted book that lands before the Library refresh does not leave its roster', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    try {
      renderWithLibrary(store);
      await openA(store);

      let resolveDelete!: () => void;
      deleteBookMock.mockReturnValue(
        new Promise<void>((r) => (resolveDelete = () => { disk.remove('A'); r(); })),
      );
      let releaseLibrary!: () => void;
      const libraryGate = new Promise<void>((r) => (releaseLibrary = r));
      vi.mocked(api.getLibrary).mockImplementation(async () => {
        await libraryGate;
        return { authors: [] } as never;
      });
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      libraryEdit.current = { book: { bookId: 'A', title: 'T0' }, patch: {} };
      fireEvent.click(await screen.findByTestId('library-delete'));
      await waitFor(() => expect(deleteBookMock).toHaveBeenCalledWith('A'));

      /* The RPC is out; A is reopened meanwhile. */
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      await act(async () => { resolveDelete(); await vi.advanceTimersByTimeAsync(500); });
      /* The mark-triggered 404 read lands before getLibrary is released. */
      await waitFor(() => expect(store.getState().bookMeta.needsFullRead?.A ?? 0).toBe(0));
      releaseLibrary();
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });

      act(() => { store.dispatch(uiActions.goHome()); });
      const logFrom = disk.log.length;
      disk.reimport('A', bundle());
      openAt(store as never, 'A');
      await waitFor(() => expect(store.getState().bookMeta.saved.A?.notes).toBe('bundle notes'));
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

      expect(store.getState().cast.characters.map((c) => c.name)).toEqual(['Bundle Eliza']);
      expect(castOnDisk3841(disk)).toEqual(['Bundle Eliza']);
      expect(elizaCastPuts(disk, logFrom)).toEqual([]);
    } finally {
      vi.mocked(api.getLibrary).mockResolvedValue({ authors: [] } as never);
      vi.useRealTimers();
    }
  });

  it('#3841 R3: while the re-import’s reopen read is out, the deleted roster is neither shown, matched nor written', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    matchVoicesMock.mockResolvedValue({
      matches: [{ characterId: 'eliza', candidates: [{ voiceId: 'auto-voice', fromBookId: 'Z', fromCharacterId: 'z', fromBookTitle: 'Zed', score: 0.9, factors: [] }] }],
    } as never);
    try {
      renderWithLibrary(store);
      await openA(store);
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });

      /* A stays open through the delete (the route sends it home afterwards), so a
         persisted reset would still have a book in scope to PUT to. Mark before the
         delete so that delete-time cast PUT falls inside the window. */
      const logFrom = disk.log.length;
      await libraryDeleteA(disk);
      disk.reimport('A', bundle());

      let releaseRead!: () => void;
      const gate = new Promise<void>((r) => (releaseRead = r));
      const read = getBookStateMock.getMockImplementation()!;
      getBookStateMock.mockImplementation(async (id: string) => {
        if (id === 'A') await gate;
        return read(id);
      });
      matchVoicesMock.mockClear();
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

      /* While the read is held. */
      expect(store.getState().cast.characters.map((c) => c.name)).not.toContain('Eliza');
      const matchedRosters = matchVoicesMock.mock.calls.map((c) => JSON.stringify(c));
      expect(matchedRosters.some((s) => s.includes('"name":"Eliza"'))).toBe(false);
      expect(disk.log.slice(logFrom).filter((p) => p.bookId === 'A' && p.slice === 'cast')).toEqual([]);
      expect(castOnDisk3841(disk)).toEqual(['Bundle Eliza']);

      releaseRead();
      await waitFor(() => expect(store.getState().cast.characters.map((c) => c.name)).toEqual(['Bundle Eliza']));
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(store.getState().cast.characters.map((c) => c.name)).toEqual(['Bundle Eliza']);
      expect(castOnDisk3841(disk)).toEqual(['Bundle Eliza']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('#3841 (control): deleting another book leaves the open book’s slices alone', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    disk.seed('B', { state: { ...bookStateFor('B', null).state, notes: null }, cast: { characters: [eliza] } });
    try {
      renderWithLibrary(store);
      await openA(store);
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      const before = store.getState().manuscript;

      deleteBookMock.mockImplementation(async (id: string) => { disk.remove(id); });
      libraryEdit.current = { book: { bookId: 'B', title: 'Book B' }, patch: {} };
      fireEvent.click(await screen.findByTestId('library-delete'));
      await waitFor(() => expect(deleteBookMock).toHaveBeenCalledWith('B'));
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });

      const after = store.getState().manuscript;
      expect(after.bookId).toBe('A');
      expect(after.manuscriptId).toBe(before.manuscriptId);
      expect(after.title).toBe(before.title);
      expect(store.getState().cast.characters.map((c) => c.name)).toEqual(['Eliza']);

      const readsBefore = reads();
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(reads()).toBe(readsBefore + 1);
      expect(store.getState().cast.characters.map((c) => c.name)).toEqual(['Eliza']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('#3841 R7: a full read in flight across the delete does not refill the deleted book’s slices', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const store = makeStoreWithScopeAndPersistence();
    const disk = wireDisk();
    disk.seed('B', { state: { ...bookStateFor('B', null).state, notes: null }, cast: { characters: [{ ...eliza, id: 'bob', name: 'Bob' }] } });
    try {
      renderWithLibrary(store);
      openAt(store as never, 'B');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
      act(() => { store.dispatch(uiActions.goHome()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });

      let resolveDelete!: () => void;
      deleteBookMock.mockReturnValue(
        new Promise<void>((r) => (resolveDelete = () => { disk.remove('A'); r(); })),
      );
      let releaseLibrary!: () => void;
      const libraryGate = new Promise<void>((r) => (releaseLibrary = r));
      vi.mocked(api.getLibrary).mockImplementation(async () => {
        await libraryGate;
        return { authors: [] } as never;
      });
      libraryEdit.current = { book: { bookId: 'A', title: 'T0' }, patch: {} };
      fireEvent.click(await screen.findByTestId('library-delete'));
      await waitFor(() => expect(deleteBookMock).toHaveBeenCalledWith('A'));

      /* A is opened while the RPC is out; the slices hold B, so this is a full
         read. The server answers it from disk before the delete removes the
         folder, and the response arrives after the delete's. */
      let releaseRead!: () => void;
      const readGate = new Promise<void>((r) => (releaseRead = r));
      const read = getBookStateMock.getMockImplementation()!;
      let gateNext = true;
      getBookStateMock.mockImplementation(async (id: string) => {
        if (id === 'A' && gateNext) {
          gateNext = false;
          const snap = await read(id);
          await readGate;
          return snap;
        }
        return read(id);
      });
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      await act(async () => { resolveDelete(); await vi.advanceTimersByTimeAsync(50); });
      await act(async () => { releaseRead(); await vi.advanceTimersByTimeAsync(500); });
      await waitFor(() => expect(store.getState().bookMeta.needsFullRead?.A ?? 0).toBe(0));
      releaseLibrary();
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });

      act(() => { store.dispatch(uiActions.goHome()); });
      const logFrom = disk.log.length;
      disk.reimport('A', bundle());
      openAt(store as never, 'A');
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

      expect(store.getState().cast.characters.map((c) => c.name)).toEqual(['Bundle Eliza']);
      expect(castOnDisk3841(disk)).toEqual(['Bundle Eliza']);
      expect(elizaCastPuts(disk, logFrom)).toEqual([]);
    } finally {
      vi.mocked(api.getLibrary).mockResolvedValue({ authors: [] } as never);
      vi.useRealTimers();
    }
  });
});

describe('Layout — empty book-state read after another book resets the slices (#3624)', () => {
  /* Opening A when the server has no saved state resolves null. The slices
     still hold B, and #3748's gate would drop every edit made there for good,
     so the empty read resets them and stamps A's identity. */
  function seedBookB(store: ReturnType<typeof makeStoreWithScopeAndPersistence>) {
    store.dispatch(
      manuscriptSlice.actions.hydrateFromBookState({
        state: { bookId: 'b2', manuscriptId: 'm2', title: 'Book B' } as never,
        sentences: [{ id: 1, chapterId: 1, text: 'B-ONLY' }] as never,
      }),
    );
    store.dispatch(
      castSlice.actions.hydrateCharacters([{ id: 'b-hero', name: 'Hero', role: 'Protagonist', color: 'peach' }]),
    );
    store.dispatch(
      changeLogSlice.actions.hydrateFromBookState([
        { id: 1, ts: 'now', date: 'today', type: 'cast', title: 'b-ev', note: '', actor: 'you' },
      ] as never),
    );
  }

  const putsTo = (bookId: string, slice?: string) =>
    putBookStateMock.mock.calls.filter(
      ([id, req]) => id === bookId && (slice === undefined || (req as { slice: string }).slice === slice),
    );

  async function openEmptyA(store: ReturnType<typeof makeStoreWithScopeAndPersistence>, status = 'cast_pending') {
    getBookStateMock.mockResolvedValue(null);
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/b1/cast']}>
          <Routes><Route path="*" element={<Layout />} /></Routes>
        </MemoryRouter>
      </Provider>,
    );
    act(() => {
      store.dispatch({ type: 'ui/openBook', payload: { id: 'b1', status } });
    });
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalledWith('b1', expect.any(AbortSignal)));
  }

  it('(a)+(d) resets the slices to A with its identity stamped, and the reset itself never PUTs', async () => {
    const store = makeStoreWithScopeAndPersistence();
    seedBookB(store);
    await openEmptyA(store);
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('b1'));
    expect(store.getState().manuscript.sentences).toEqual([]);
    expect(store.getState().cast.characters).toEqual([]);
    expect(store.getState().changeLog.events).toEqual([]);
    // Past the 500 ms persistence debounce: a persisted reset would have PUT by now.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(putsTo('b1')).toEqual([]);
  });

  it("(f) empties the chapters slice too, so Generate/Listen don't list B's chapters under A, with no PUT", async () => {
    const store = makeStoreWithScopeAndPersistence();
    seedBookB(store);
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId: 'b2',
        chapters: [{ id: 1, title: 'B-CHAPTER', slug: 'b-chapter' }] as never,
        completedSlugs: [],
        characters: [],
      }),
    );
    expect(store.getState().chapters.chapters).toHaveLength(1);
    await openEmptyA(store);
    await waitFor(() => expect(store.getState().chapters.chapters).toEqual([]));
    expect(store.getState().chapters.currentBookId).toBe('b1');
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(putsTo('b1')).toEqual([]);
  });

  it("(b) an edit after the empty read PUTs to A with A's data only", async () => {
    const store = makeStoreWithScopeAndPersistence();
    seedBookB(store);
    await openEmptyA(store);
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('b1'));
    act(() => {
      store.dispatch(castSlice.actions.setCharacters([{ id: 'a-new', name: 'New', role: '', color: 'peach' }] as never));
      store.dispatch(
        changeLogSlice.actions.appendLogEvent({
          id: 2, ts: 'now', date: 'today', type: 'cast', title: 'a-ev', note: '', actor: 'you',
        } as never),
      );
    });
    await waitFor(() => {
      const castPuts = putsTo('b1', 'cast');
      expect(castPuts).toHaveLength(1);
      const patch = (castPuts[0][1] as { patch: { characters: Array<{ id: string }> } }).patch;
      expect(patch.characters.map((c) => c.id)).toEqual(['a-new']);
    });
    await waitFor(() => expect(putsTo('b1', 'changeLog')).toHaveLength(1));
    const all = JSON.stringify(putBookStateMock.mock.calls.filter(([id]) => id === 'b1'));
    for (const leak of ['b-hero', 'b-ev', 'B-ONLY']) expect(all).not.toContain(leak);
  });

  it('(c) does not reset when no other book is held (fresh upload mid-analysis)', async () => {
    const store = makeStoreWithScopeAndPersistence();
    store.dispatch(
      manuscriptSlice.actions.uploadComplete({
        manuscriptId: 'm-up', title: 'Fresh', format: 'plaintext', wordCount: 3, sourceText: 'abc',
      } as never),
    );
    store.dispatch(castSlice.actions.hydrateCharacters([{ id: 'up-hero', name: 'Hero', role: '', color: 'peach' }]));
    await openEmptyA(store, 'analysing');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(store.getState().manuscript).toMatchObject({ manuscriptId: 'm-up', sourceText: 'abc', bookId: null });
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['up-hero']);
  });

  it('(i) stamps the pair when the slices hold nothing at all, so writers mirror into A (#3519)', async () => {
    const store = makeStoreWithScopeAndPersistence();
    expect(store.getState().loadedBook).toEqual({ loadedBookId: null, loadedManuscriptId: null });
    await openEmptyA(store);
    await waitFor(() =>
      expect(store.getState().loadedBook).toEqual({ loadedBookId: 'b1', loadedManuscriptId: null }),
    );
    expect(store.getState().manuscript).toMatchObject({ bookId: 'b1', manuscriptId: null });
    expect(store.getState().chapters.currentBookId).toBe('b1');
  });

  it('(g) resets after a reload too: the pair is empty but the restored manuscript id names B (#3519)', async () => {
    const store = makeStoreWithScopeAndPersistence({ manuscript: restoredManuscript('b2') });
    await openEmptyA(store);
    await waitFor(() =>
      expect(store.getState().loadedBook).toEqual({ loadedBookId: 'b1', loadedManuscriptId: null }),
    );
    expect(store.getState().manuscript).toMatchObject({ bookId: 'b1', manuscriptId: null, title: null });
  });

  it('(h) resets on the pair alone naming B, whatever the manuscript id says (#3519)', async () => {
    const store = makeStoreWithScopeAndPersistence({
      manuscript: restoredManuscript('b1'),
      loadedBook: { loadedBookId: 'b2', loadedManuscriptId: 'mns_b2' },
    });
    await openEmptyA(store);
    await waitFor(() =>
      expect(store.getState().loadedBook).toEqual({ loadedBookId: 'b1', loadedManuscriptId: null }),
    );
    expect(store.getState().manuscript.title).toBeNull();
  });

  it('(e) does not reset when the slices already hold the book being opened', async () => {
    const store = makeStoreWithScopeAndPersistence();
    store.dispatch(
      manuscriptSlice.actions.hydrateFromBookState({
        state: { bookId: 'b1', manuscriptId: 'm1', title: 'Book A' } as never,
        sentences: [{ id: 1, chapterId: 1, text: 'A-ONLY' }] as never,
      }),
    );
    /* Cast left empty on purpose: a confirm-stage book with no cast is not
       "ready", so the full load runs (and reads null) even though the
       slices already hold A. */
    await openEmptyA(store);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(store.getState().manuscript.bookId).toBe('b1');
    expect(store.getState().manuscript.sentences.map((s) => s.text)).toEqual(['A-ONLY']);
  });
});

describe('Layout — config hydration on mount (#3084 P13)', () => {
  it('loads the config slice without Advanced Settings being opened, so the GPU guards know the TTS card', async () => {
    vi.mocked(api.getConfig).mockResolvedValueOnce({
      groups: [],
      descriptors: [],
      values: { 'tts.kokoro.device': { key: 'tts.kokoro.device', effective: 'cuda:0', source: 'override', locked: false, overridden: true } },
      restartPending: false,
      cudaEnvShadow: false,
      envCleanupCandidates: [],
    } as never);
    const store = makeStore();
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    await waitFor(() => expect(ttsDeviceKeyFor('kokoro-v1', store.getState().config.values)).toBe('cuda:0'));
  });

  it('#3084 N5 — the same mount poll feeds the guards the device the sidecar resolved for an auto engine', async () => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      qwenDeviceKey: 'cuda:1',
      devices: { qwen: 'cuda', kokoro: 'cpu', coqui: null },
    } as never);
    const store = makeStore();
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    await waitFor(() =>
      expect(store.getState().config.ttsReportedDevices).toEqual({
        qwenDeviceKey: 'cuda:1',
        families: { qwen: 'cuda', kokoro: 'cpu', coqui: null },
      }),
    );
    expect(ttsDeviceKeyFor('qwen3-tts-0.6b', store.getState().config.values, store.getState().config.ttsReportedDevices)).toBe('cuda:1');
    /* getSidecarHealth is sticky in this file (see its own note), so put the default back. */
    vi.mocked(api.getSidecarHealth).mockResolvedValue({ status: 'unreachable', url: '(test)' });
  });
});

describe('Layout - showInfo primary action while the named book restructures (#3400 pass 8)', () => {
  function InfoProbe() {
    const ctx = useOutletContext<LayoutContext>();
    useEffect(() => {
      ctx.showInfo({
        title: 'Manuscript re-parsed',
        body: 'body',
        primaryLabel: 'Analyse now',
        onPrimary: () => undefined,
        restructureBookId: 'b1',
      });
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return null;
  }

  it('disables the dialog primary button while that book restructures and re-enables it after', async () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route element={<Layout />}>
              <Route path="*" element={<InfoProbe />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    const btn = await screen.findByRole('button', { name: /Analyse now/i });
    expect(btn).not.toBeDisabled();
    act(() => {
      store.dispatch(uiActions.setRestructuringBook('b1'));
    });
    expect(screen.getByRole('button', { name: /Analyse now/i })).toBeDisabled();
    act(() => {
      store.dispatch(uiActions.clearRestructuringBook('b1'));
    });
    expect(screen.getByRole('button', { name: /Analyse now/i })).not.toBeDisabled();
  });
});

describe('Layout — a stalled book-state read is bounded and retried (#3426)', () => {
  const hydrateToast = (store: ReturnType<typeof makeStore>) =>
    store.getState().notifications.toasts.some((t) => t.dedupeKey === 'revisions-hydrate-failed');
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const castOf = (name: string) => ({ characters: [{ id: 'eliza', name, role: '', color: 'narrator' }] });
  const neverSettles = () => new Promise<never>(() => {});

  it('T1: a stalled full read shows the notice at 15 s and retries', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock
        .mockImplementationOnce(neverSettles)
        .mockResolvedValueOnce(bookStateFor('A', revState('A', null, 0, [])));
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(14000);
      expect(hydrateToast(store)).toBe(false);
      expect(getBookStateMock).toHaveBeenCalledTimes(1);
      await advance(1500); // +15 500
      expect(hydrateToast(store)).toBe(true);
      expect(getBookStateMock).toHaveBeenCalledTimes(1);
      await advance(1000); // +16 500 (retry due at +17 000)
      expect(getBookStateMock).toHaveBeenCalledTimes(1);
      await advance(1000); // +17 500
      expect(getBookStateMock).toHaveBeenCalledTimes(2);
      expect(store.getState().manuscript.bookId).toBe('A');
      expect(hydrateToast(store)).toBe(false);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("T2: a timed-out read's late answer is discarded", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let resolveFirst!: (v: unknown) => void;
      getBookStateMock
        .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
        .mockResolvedValueOnce(bookStateFor('A', revState('A', null, 0, []), { cast: castOf('Second') }));
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(17500);
      expect(getBookStateMock).toHaveBeenCalledTimes(2);
      expect(store.getState().cast.characters.map((c) => c.name)).toContain('Second');
      await act(async () => { resolveFirst(bookStateFor('A', revState('A', null, 0, []), { cast: castOf('First') })); });
      await advance(500);
      const names = store.getState().cast.characters.map((c) => c.name);
      expect(names).toContain('Second');
      expect(names).not.toContain('First');
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('T3: the retry schedule is 2 s, 4 s, 8 s, 16 s, then 30 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockRejectedValue(new Error('disk error'));
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(0);
      // Calls land at 0, 2 000, 6 000, 14 000, 30 000, 60 000, 90 000 ms.
      const landings = [0, 2000, 6000, 14000, 30000, 60000, 90000];
      let now = 0;
      for (let i = 1; i < landings.length; i++) {
        await advance(landings[i] - 500 - now);
        now = landings[i] - 500;
        expect(getBookStateMock).toHaveBeenCalledTimes(i);
        await advance(1000);
        now += 1000;
        expect(getBookStateMock).toHaveBeenCalledTimes(i + 1);
      }
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('T4: a stalled revisions-only read stays silent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockResolvedValueOnce(bookStateFor('A', revState('A', null, 0, [])));
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(100);
      expect(store.getState().manuscript.bookId).toBe('A');
      getBookStateMock.mockImplementationOnce(neverSettles);
      act(() => { store.dispatch(uiActions.goHome()); });
      openAt(store, 'A');
      await advance(20000);
      expect(getBookStateMock).toHaveBeenCalledTimes(2);
      expect(hydrateToast(store)).toBe(false);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('T5: leaving the book cancels the bound and the retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockImplementation((id: string) =>
        id === 'A' ? neverSettles() : Promise.resolve(bookStateFor('B', revState('B', null, 0, []))));
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(5000);
      openAt(store, 'B');
      await advance(100);
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
      await advance(60000);
      expect(hydrateToast(store)).toBe(false);
      expect(getBookStateMock.mock.calls.filter(([id]) => id === 'A')).toHaveLength(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('Layout — a failed book read re-runs the save wait and aborts what it abandons (#3426 pass 1)', () => {
  const hydrateToast = (store: ReturnType<typeof makeStore>) =>
    store.getState().notifications.toasts.some((t) => t.dedupeKey === 'revisions-hydrate-failed');
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  /* never settles on its own; rejects like fetch does when its signal aborts */
  const hung = (signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  const getsOf = (id: string) => getBookStateMock.mock.calls.filter(([i]) => i === id);

  it('R1: an edit made during the read-retry backoff is sent before the retry reads', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const disk: { cast: Character[] } = { cast: [{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' } as Character] };
      const calls: string[] = [];
      let n = 0;
      getBookStateMock.mockImplementation(async (id: string) => {
        const i = n++;
        if (i === 1) {
          calls.push('get:reject');
          throw new Error('disk error');
        }
        calls.push(`get:${disk.cast[0].name}`);
        return bookStateFor(id, revState(id, null, 0, []), { cast: { characters: disk.cast } });
      });
      putBookStateMock.mockImplementation((_id: string, req: { slice: string; patch: { characters?: Character[] } }) => {
        if (req.slice === 'cast') {
          disk.cast = req.patch.characters!;
          calls.push(`put:cast:${disk.cast[0].name}`);
        }
        return Promise.resolve();
      });
      const store = makeStoreWithScopeAndPersistence();
      openAt(store as never, 'A');
      renderLayoutAt(store as never, 'A');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
      await act(async () => { await store.dispatch(flushBookPersistence('A') as never); });
      act(() => { store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' })); });
      await advance(1950);
      expect(calls).toContain('get:reject');
      act(() => { store.dispatch(castActions.renameCharacter({ characterId: 'eliza', name: 'Eliza Vane' })); });
      await advance(3000);
      expect(store.getState().cast.characters.find((c) => c.id === 'eliza')?.name).toBe('Eliza Vane');
      expect(disk.cast[0].name).toBe('Eliza Vane');
      expect(calls.indexOf('put:cast:Eliza Vane')).toBeGreaterThanOrEqual(0);
      expect(calls.indexOf('put:cast:Eliza Vane')).toBeLessThan(calls.lastIndexOf('get:Eliza Vane'));
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('A1: a timed-out attempt is aborted when it expires', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockImplementation((_id: string, signal?: AbortSignal) => hung(signal));
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(14000);
      const first = getBookStateMock.mock.calls[0][1] as AbortSignal;
      expect(first).toBeInstanceOf(AbortSignal);
      expect(first.aborted).toBe(false);
      await advance(1500);
      expect(first.aborted).toBe(true);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('A2: leaving the book aborts the in-flight attempt', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockImplementation((id: string, signal?: AbortSignal) =>
        id === 'A' ? hung(signal) : Promise.resolve(bookStateFor('B', revState('B', null, 0, []))));
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(5000);
      const signal = getsOf('A')[0][1] as AbortSignal;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      openAt(store, 'B');
      await advance(100);
      expect(signal.aborted).toBe(true);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('A5: a hydrate read that takes 16 s on every attempt lands on a later attempt (the bound grows)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockImplementation(
        (_id: string, signal?: AbortSignal) =>
          new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve(bookStateFor('A', revState('A', null, 0, []))), 16000);
            signal?.addEventListener('abort', () => {
              clearTimeout(t);
              reject(new DOMException('aborted', 'AbortError'));
            });
          }),
      );
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(120000);
      expect(store.getState().manuscript.bookId).toBe('A');
      expect(getsOf('A')).toHaveLength(2);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('A3: never more than one getBookState(A) is open across the retry schedule', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let open = 0;
      let maxOpen = 0;
      getBookStateMock.mockImplementation((_id: string, signal?: AbortSignal) => {
        open++;
        maxOpen = Math.max(maxOpen, open);
        signal?.addEventListener('abort', () => { open--; });
        return hung(signal);
      });
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      for (let t = 0; t < 60; t++) await advance(5000); // attempts at 0, 17, 51, 119, 195, 285 (bound 15, 30, 60 s...)
      expect(getsOf('A').length).toBeGreaterThanOrEqual(6);
      expect(maxOpen).toBe(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('A4: an abort adds no second notice and no extra retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockImplementation((_id: string, signal?: AbortSignal) => hung(signal));
      const store = makeStore();
      let toastPushes = 0;
      let seen = 0;
      store.subscribe(() => {
        const n = store.getState().notifications.toasts.filter((t) => t.dedupeKey === 'revisions-hydrate-failed').length;
        if (n > seen) toastPushes++;
        seen = n;
      });
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(17500); // expiry at 15 s, retry at 17 s
      expect(getsOf('A')).toHaveLength(2);
      expect(toastPushes).toBe(1);
      expect(warn.mock.calls.filter(([m]) => String(m).includes('hydrate failed'))).toHaveLength(1);
      await advance(17000); // second expiry at 32 s; its retry is due at 36 s
      expect(getsOf('A')).toHaveLength(2);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('C1: leaving during the retry backoff cancels the retry timer (no further read of A)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockImplementation((id: string, signal?: AbortSignal) =>
        id === 'A' ? hung(signal) : Promise.resolve(bookStateFor('B', revState('B', null, 0, []))));
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await advance(16000); // expired at 15 s; retry due at 17 s
      expect(hydrateToast(store)).toBe(true);
      expect(getsOf('A')).toHaveLength(1);
      openAt(store, 'B');
      await advance(100);
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('B'));
      await advance(60000);
      expect(getsOf('A')).toHaveLength(1);
      expect(hydrateToast(store)).toBe(false);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});

/* #3713 / PR #4004 (owner decision after pass 5) — the blunt repaired-id gate, end to end through the real
   Layout, the real persistence middleware and the real `repairFetch`. A fake server answers `fetch` the way the
   gate does: once the sweep has run, a write to the repaired id without the current epoch is a 409
   `book_repaired_reload`. This page never read an epoch (it loaded before the repair), so its first gated write
   is refused and the page reloads, ONCE; nothing it sends afterwards reaches the server. These are the client
   halves of the reviewers' repros from passes 3 to 5: the kept twin must come out byte-identical in each. */
describe('Layout — a page loaded before a duplicate-bookId repair (#3713)', () => {
  const PREV = 'a__s__t';
  const row = (id: string, name: string) => ({ id, name, role: '', color: 'narrator' }) as Character;
  const names = (s: ReturnType<ReturnType<typeof makeStoreWithScopeAndPersistence>['getState']>) =>
    s.cast.characters.map((c) => c.name);
  const settle = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  const LOSER = [row('l', 'Loser Row')];
  const WINNER = [row('a', 'Winner A'), row('b', 'Winner B'), row('c', 'Winner C')];

  let reload: ReturnType<typeof vi.fn>;

  function fakeServer() {
    const server = {
      gated: false,
      down: false,
      epoch: 'epoch-now',
      cast: LOSER as Character[],
      /* the twin that kept the id: what its files hold, serialised, so "byte-identical" is literal */
      kept: JSON.stringify({ cast: WINNER, title: 'Winner title', castConfirmed: false, sentences: [] }),
      /* every write that reached the server, and what it answered */
      writes: [] as Array<{ method: string; url: string; slice?: string; epoch: string | null; status: number }>,
    };
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (server.down) throw new TypeError('Failed to fetch');
      /* Only the book routes are modelled; anything else (queue, config) is a network failure. */
      if (!url.startsWith('/api/books/')) throw new Error('no network');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return new Response('{}');
      const epoch = new Headers(init?.headers).get('x-repair-epoch');
      const slice = init?.body ? (JSON.parse(String(init.body)) as { slice?: string }).slice : undefined;
      const exempt = /\/(listen-progress|shelf-status|listen-stats)$/.test(url);
      if (server.gated && !exempt && url.includes(PREV) && epoch !== server.epoch) {
        server.writes.push({ method, url, slice, epoch, status: 409 });
        return new Response(JSON.stringify({ error: 'repaired', code: 'book_repaired_reload' }), { status: 409 });
      }
      server.writes.push({ method, url, slice, epoch, status: 200 });
      if (server.gated && !exempt) {
        /* a write that got through lands on the kept twin */
        const k = JSON.parse(server.kept) as { cast: Character[]; [k: string]: unknown };
        const req = JSON.parse(String(init?.body ?? '{}')) as { slice?: string; patch?: Record<string, unknown> };
        if (req.slice === 'cast') k.cast = (req.patch?.characters as Character[]) ?? k.cast;
        else Object.assign(k, req.patch ?? { touched: url });
        server.kept = JSON.stringify(k);
      } else if (slice === 'cast') {
        server.cast = (JSON.parse(String(init?.body)) as { patch: { characters: Character[] } }).patch.characters;
      }
      return new Response('{}', { status: 200 });
    });
    getBookStateMock.mockImplementation(async (id: string) => {
      await repairFetch(`/api/books/${id}/state`);
      const base = bookStateFor(id, revState(id, null, 0, []));
      const cast = server.gated ? (JSON.parse(server.kept) as { cast: Character[] }).cast : server.cast;
      return { ...base, state: { ...base.state, title: 'T' }, cast: { characters: cast } };
    });
    putBookStateMock.mockImplementation(async (id: string, req: unknown) => {
      const res = await repairFetch(`/api/books/${id}/state`, { method: 'PUT', body: JSON.stringify(req) });
      if (!res.ok) throw new Error(`Book state PUT failed (${res.status})`);
      return undefined;
    });
    deleteBookMock.mockImplementation(async (id: string) => {
      const res = await repairFetch(`/api/books/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`delete refused (${res.status})`);
    });
    return server;
  }

  function renderWithLibrary(store: ReturnType<typeof makeStoreWithScopeAndPersistence>) {
    return render(
      <Provider store={store}>
        <MemoryRouter initialEntries={[`/books/${PREV}/cast`]}>
          <Routes>
            <Route path="*" element={<Layout />}>
              <Route path="*" element={<BooksRoute />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
  }

  /** A page that opened the id while it named the copy, before the restart. */
  async function openLoserTab() {
    const server = fakeServer();
    const store = makeStoreWithScopeAndPersistence();
    renderWithLibrary(store);
    act(() => { store.dispatch(uiActions.openBook({ id: PREV, status: 'voices_pending' })); });
    await waitFor(() => expect(names(store.getState())).toEqual(['Loser Row']));
    await settle();
    return { server, store };
  }
  /* The restart: the sweep gave the id to the other twin, and the gate holds. */
  const sweep = (server: ReturnType<typeof fakeServer>) => {
    server.gated = true;
    server.writes.length = 0;
  };
  const keptBefore = (server: ReturnType<typeof fakeServer>) => server.kept;
  const refusedOnce = (server: ReturnType<typeof fakeServer>) => {
    expect(server.writes.filter((w) => w.status === 200 && w.url.includes(PREV))).toEqual([]);
    expect(server.writes.filter((w) => w.status === 409)).toHaveLength(1);
    expect(reload).toHaveBeenCalledTimes(1);
  };

  beforeEach(() => {
    __resetRepairEpochForTest();
    sessionStorage.clear();
    reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    __resetRepairEpochForTest();
  });

  it('Library edit, then reopen and edit (pass 4): the edit is refused, the page reloads once, nothing else is sent', async () => {
    const { server, store } = await openLoserTab();
    act(() => { store.dispatch(uiActions.goHome()); });
    await settle();
    sweep(server);
    const before = keptBefore(server);
    libraryEdit.current = { book: { bookId: PREV, title: 'T' }, patch: { title: 'Renamed original' } };
    fireEvent.click(await screen.findByTestId('library-edit'));
    await settle(300);
    act(() => { store.dispatch(uiActions.openBook({ id: PREV, status: 'voices_pending' })); });
    await settle(300);
    act(() => { store.dispatch(castActions.updateCharacter(row('l', 'Edited'))); });
    await settle(1500);
    refusedOnce(server);
    expect(server.kept).toBe(before);
    expect(store.getState().notifications.toasts).toEqual([]); // nothing shown: the reload is the answer
  });

  it('Voices Compare save, then Save again (pass 5): the second save is never sent', async () => {
    const { server } = await openLoserTab();
    sweep(server);
    const before = keptBefore(server);
    const compare = JSON.stringify({ gender: 'male', ageRange: 'teen', tone: { warmth: 10, pace: 50 } });
    const url = `/api/books/${PREV}/cast/l/series-patch`;
    void repairFetch(url, { method: 'POST', body: compare });
    await settle(50);
    void repairFetch(url, { method: 'POST', body: compare }); // the modal stayed open and dirty
    await settle(300);
    refusedOnce(server);
    expect(server.kept).toBe(before);
  });

  it('a save kept across the restart, re-sent after the mini-player keepalive (pass 3): refused once, then nothing', async () => {
    const { server, store } = await openLoserTab();
    server.down = true; // the restart begins: the save fails on transport and is kept for a retry
    act(() => { store.dispatch(castActions.updateCharacter(row('l', 'Kept across the restart'))); });
    await settle(800);
    sweep(server);
    server.down = false;
    const before = keptBefore(server);
    /* the mini-player's keepalive flush: a listener write, exempt, so it lands */
    await act(async () => {
      await fetch(`/api/books/${PREV}/listen-stats`, { method: 'PUT', keepalive: true, body: '{"days":{}}' });
    });
    await settle(4500); // the kept save's retries
    expect(server.writes.filter((w) => w.status === 200).map((w) => w.url)).toEqual([`/api/books/${PREV}/listen-stats`]);
    expect(server.writes.filter((w) => w.status === 409)).toHaveLength(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(server.kept).toBe(before);
  }, 15_000);

  it('a manuscript save queued behind a refused cast save (pass 4): the queued one is never sent', async () => {
    const { server, store } = await openLoserTab();
    sweep(server);
    const before = keptBefore(server);
    act(() => { store.dispatch(castActions.updateCharacter(row('l', 'Edited in the gap'))); });
    act(() => { store.dispatch(manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId: 1, characterId: 'x' })); });
    act(() => { store.dispatch(changeLogActions.wipeBookShapeEvents()); });
    await settle(1500);
    refusedOnce(server);
    expect(server.kept).toBe(before);
  });

  it('a stale Library row: Delete on the repaired id is refused and reloads; nothing is deleted', async () => {
    const { server, store } = await openLoserTab();
    act(() => { store.dispatch(uiActions.goHome()); });
    await settle();
    sweep(server);
    libraryEdit.current = { book: { bookId: PREV, title: 'T' }, patch: {} };
    fireEvent.click(await screen.findByTestId('library-delete'));
    await settle(300);
    refusedOnce(server);
  });

  it('CONTROL: a page loaded after the repair carries the current epoch and its edit lands on the kept twin', async () => {
    const server = fakeServer();
    sweep(server);
    const fetchWrite = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) =>
      url === '/api/info' ? new Response(JSON.stringify({ repairEpoch: server.epoch })) : fetchWrite(url, init),
    );
    const { loadRepairEpoch } = await import('../lib/repair-epoch');
    loadRepairEpoch();
    const store = makeStoreWithScopeAndPersistence();
    renderWithLibrary(store);
    act(() => { store.dispatch(uiActions.openBook({ id: PREV, status: 'voices_pending' })); });
    await waitFor(() => expect(names(store.getState())).toEqual(['Winner A', 'Winner B', 'Winner C']));
    await settle();
    act(() => { store.dispatch(castActions.updateCharacter(row('a', 'Edited after the reload'))); });
    await settle(900);
    expect(reload).not.toHaveBeenCalled();
    expect(server.writes.filter((w) => w.slice === 'cast')).toEqual([
      expect.objectContaining({ status: 200, epoch: 'epoch-now' }),
    ]);
    expect(server.kept).toContain('Edited after the reload');
  });

  it('CONTROL: with no repair the same edit goes through, and nothing reloads', async () => {
    const { server, store } = await openLoserTab();
    act(() => { store.dispatch(castActions.updateCharacter(row('l', 'Edited'))); });
    await settle(900);
    expect(server.cast.map((c) => c.name)).toEqual(['Edited']);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('Layout — the duplicate-review far-book read is bounded and aborted (#3967)', () => {
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  /* never settles on its own; rejects like fetch does when its signal aborts */
  const hung = (signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  /* Different surface names ('Eliza' / 'Eliza Gray') — identical names read as already linked. */
  const voice = (bookId: string) => ({
    id: 'eliza', character: bookId === 'A' ? 'Eliza' : 'Eliza Gray', bookTitle: `Book ${bookId}`, bookId, attributes: [], usedIn: 1,
    source: 'current', gradient: ['#000', '#fff'], ttsVoice: { provider: 'gemini', name: 'Kore', description: '' },
  });
  const libBook = (bookId: string) => ({
    bookId, title: `Book ${bookId}`, author: 'Della Renwick', series: 'The Series', isStandalone: false,
    status: 'cast_pending', tags: [],
  });
  const lib = { authors: [{ name: 'Della Renwick', series: [{ name: 'The Series', books: [libBook('A'), libBook('B')] }] }] };
  const farReads = () => getBookStateMock.mock.calls.filter(([id]) => id === 'B');

  /* Opens book A with Eliza's profile drawer up, then clicks the
     "Possible duplicate of …" chip, which starts the far-book (B) read. */
  async function openDuplicateReview() {
    vi.mocked(api.getLibrary).mockResolvedValue(lib as never);
    vi.mocked(api.getVoices).mockResolvedValue({ voices: [voice('A'), voice('B')], dropped: [] } as never);
    getBookStateMock.mockImplementation((id: string, signal?: AbortSignal) =>
      id === 'B' ? hung(signal) : Promise.resolve(bookStateFor(id, revState(id, null, 0, []))));
    const store = makeStore();
    openAt(store, 'A');
    const view = renderLayoutAt(store, 'A');
    await waitFor(() => expect(store.getState().cast.characters.length).toBeGreaterThan(0));
    act(() => { store.dispatch(uiActions.setOpenProfileId('eliza')); });
    fireEvent.click(await screen.findByRole('button', { name: /Possible duplicate of/i }));
    await waitFor(() => expect(farReads().length).toBeGreaterThan(0));
    return { store, view };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(api.getLibrary).mockResolvedValue({ authors: [] } as never);
    vi.mocked(api.getVoices).mockResolvedValue({ voices: [], dropped: [] } as never);
  });

  it('(a) timeout: a far-book read that never answers is aborted after 15 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await openDuplicateReview();
      const signal = farReads()[0][1] as AbortSignal;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      await advance(15_500);
      expect(signal.aborted).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('(c) an expired far-book read is retried', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await openDuplicateReview();
      /* the next far-book read answers with the far cast */
      getBookStateMock.mockImplementation((id: string) =>
        id === 'B'
          ? Promise.resolve({
              ...bookStateFor('B', revState('B', null, 0, [])),
              cast: { characters: [{ id: 'eliza', voiceId: 'eliza', name: 'Eliza Gray' }] },
            })
          : Promise.resolve(bookStateFor(id, revState(id, null, 0, []))));
      expect(farReads()).toHaveLength(1);
      await advance(15_500);
      await advance(2_000);
      expect(farReads()).toHaveLength(2);
      expect(warn.mock.calls.filter(([m]) => String(m).includes('[duplicate-review]'))).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('(d) closing the review while the retry timer is pending issues no further far-book read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { store } = await openDuplicateReview();
      await advance(15_500);
      expect(farReads()).toHaveLength(1);
      act(() => { store.dispatch(uiActions.setOpenProfileId(null)); });
      await advance(60_000);
      expect(farReads()).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('(b) closing the review before 15 s aborts the read with no [duplicate-review] warn', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { store } = await openDuplicateReview();
      const signal = farReads()[0][1] as AbortSignal;
      await advance(5_000);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      /* Closing the profile drawer drops the candidate, so the effect cleans up. */
      act(() => { store.dispatch(uiActions.setOpenProfileId(null)); });
      await advance(100);
      expect(signal.aborted).toBe(true);
      await advance(20_000);
      expect(warn.mock.calls.filter(([m]) => String(m).includes('[duplicate-review]'))).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('Layout — the stale-audio banner and the regenerate modal agree on excluded chapters (#3919)', () => {
  beforeEach(() => {
    profileDrawerStub.on = true;
  });
  afterEach(() => {
    cleanup(); // unmount while the media stubs are still in place
    vi.restoreAllMocks();
    profileDrawerStub.on = false;
  });

  const eliza = (n: number, excluded = false): Chapter =>
    ({ id: n, title: `Chapter ${n}`, duration: '10:00', state: 'done', progress: 1, excluded, characters: { eliza: 'done' } }) as Chapter;

  async function saveVoiceChange(chapters: Chapter[]) {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    const store = makeStore();
    openAt(store, 'A');
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books/A/cast']}>
          <Routes><Route path="*" element={<><Layout /><StaleAudioBanner /></>} /></Routes>
        </MemoryRouter>
      </Provider>,
    );
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    act(() => {
      store.dispatch(chaptersSlice.actions.setChapters(chapters));
      store.dispatch(uiActions.setOpenProfileId('eliza'));
    });
    fireEvent.click(await screen.findByTestId('mock-profile-save'));
    return store;
  }

  it('names only the included chapter in the banner and lists the same one in the modal', async () => {
    const store = await saveVoiceChange([eliza(1, true), eliza(4)]);
    expect(store.getState().ui.staleAudio?.chapterIds).toEqual([4]);
    expect(await screen.findByTestId('stale-audio-banner')).toHaveTextContent(/across 1 chapter\./);
    fireEvent.click(screen.getByRole('button', { name: /Regenerate…/ }));
    const chips = await screen.findByTestId('regen-affected-chapters');
    expect(chips.textContent).toMatch(/CH 04/);
    expect(chips.textContent).not.toMatch(/CH 01/);
  });

  it('raises no banner when the character only speaks in an excluded chapter', async () => {
    const store = await saveVoiceChange([eliza(1, true)]);
    expect(store.getState().ui.staleAudio).toBeNull();
    expect(screen.queryByTestId('stale-audio-banner')).toBeNull();
  });
});

describe('Layout — a rejected profile-drawer merge re-reads the cast (plan 291, #4031)', () => {
  beforeEach(() => {
    profileDrawerStub.on = true;
  });
  afterEach(() => {
    cleanup(); // unmount while the media stubs are still in place
    vi.restoreAllMocks();
    profileDrawerStub.on = false;
  });

  it('a rejected merge or accept re-hydrates the cast', async () => {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    const store = makeStore();
    openAt(store, 'A');
    renderLayoutAt(store, 'A');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    const reads = getBookStateMock.mock.calls.length;
    /* The merge finished its writes and then failed the request (C3). */
    const onDisk = [
      { id: 'eliza', name: 'Eliza', role: '', color: 'narrator' },
      { id: 'kestrel', name: 'Kestrel', role: '', color: 'peach' },
    ];
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null, { cast: { characters: onDisk } }));
    mergeCharactersMock.mockRejectedValueOnce(new Error('retirement failed'));
    act(() => {
      store.dispatch(uiActions.setOpenProfileId('eliza'));
    });
    fireEvent.click(await screen.findByTestId('mock-profile-merge'));
    await waitFor(() => expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['eliza', 'kestrel']));
    expect(mergeCharactersMock).toHaveBeenCalledWith({ bookId: 'A', sourceId: 'eliza', targetId: 'other' });
    expect(getBookStateMock.mock.calls.length).toBeGreaterThan(reads);
  });

  it('blocks the page while the drawer merge runs (#6866)', async () => {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    let finish!: () => void;
    mergeCharactersMock.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ characters: [] }))),
    );
    const store = makeStore();
    openAt(store, 'A');
    renderLayoutAt(store, 'A');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    act(() => {
      store.dispatch(uiActions.setOpenProfileId('eliza'));
    });
    const button = await screen.findByTestId('mock-profile-merge');
    const page = button.closest('body > *')!;
    fireEvent.click(button);

    expect(page).toHaveAttribute('inert');
    expect(store.getState().ui.mergingBookId).toBe('A');
    await act(async () => {
      finish();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(page).not.toHaveAttribute('inert');
    expect(store.getState().ui.mergingBookId).toBeNull();
  });

  it('sends no drawer merge while a queued save cannot be sent (#5609)', async () => {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    const unsent: Middleware = () => (next) => (action) =>
      (action as { type?: string }).type === 'persistence/flushBook'
        ? Promise.resolve({ failedSlices: ['manuscript'] })
        : next(action);
    const store = makeStore([unsent]);
    openAt(store, 'A');
    renderLayoutAt(store, 'A');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    mergeCharactersMock.mockClear();
    const reads = getBookStateMock.mock.calls.length;
    act(() => {
      store.dispatch(uiActions.setOpenProfileId('eliza'));
    });
    fireEvent.click(await screen.findByTestId('mock-profile-merge'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mergeCharactersMock).not.toHaveBeenCalled();
    expect(getBookStateMock.mock.calls.length).toBe(reads);
    expect(store.getState().ui.stage).toMatchObject({ openProfileId: 'eliza' });
  });

  /* R55 (PR #4103 pass 5) — the server refuses a merge while an analysis runs (one started
     from another device, or seen by a stale tab). It takes the refused cast PUT's path: the
     read-only toast, the era latched so the cast reads as read-only, and no crash. */
  it('a merge answered 409 book_busy shows the read-only toast and latches the cast read-only', async () => {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    getBookBusyMock.mockImplementation(async () => ['analysis']);
    try {
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
      const before = store.getState().cast.characters.map((c) => c.id);
      mergeCharactersMock.mockRejectedValueOnce(
        Object.assign(new Error('This book is busy (analysing).'), { code: 'book_busy' }),
      );
      act(() => {
        store.dispatch(uiActions.setOpenProfileId('eliza'));
      });
      fireEvent.click(await screen.findByTestId('mock-profile-merge'));
      await waitFor(() =>
        expect(store.getState().notifications.toasts.some((t) => t.dedupeKey === 'cast-read-only')).toBe(true),
      );
      expect(store.getState().cast.analysisEra?.A).toBeDefined();
      expect(store.getState().cast.characters.map((c) => c.id)).toEqual(before);
    } finally {
      getBookBusyMock.mockImplementation(async () => []);
    }
  });

  /* R57 (PR #4103 pass 5b) — an unlink-alias split (a new character) is refused the same way. */
  it('an unlink-alias answered 409 book_busy shows the read-only toast and latches the cast read-only', async () => {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    getBookBusyMock.mockImplementation(async () => ['analysis']);
    try {
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
      const before = store.getState().cast.characters;
      unlinkAliasMock.mockRejectedValueOnce(
        Object.assign(new Error('This book is busy (analysing).'), { code: 'book_busy' }),
      );
      act(() => {
        store.dispatch(uiActions.setOpenProfileId('eliza'));
      });
      fireEvent.click(await screen.findByTestId('mock-profile-unlink'));
      await waitFor(() =>
        expect(store.getState().notifications.toasts.some((t) => t.dedupeKey === 'cast-read-only')).toBe(true),
      );
      expect(unlinkAliasMock).toHaveBeenCalledWith({ bookId: 'A', sourceCharacterId: 'eliza', aliasName: 'Liza' });
      expect(store.getState().cast.analysisEra?.A).toBeDefined();
      expect(store.getState().cast.characters).toEqual(before);
    } finally {
      getBookBusyMock.mockImplementation(async () => []);
    }
  });

  it.each([
    ['a split', 'mock-profile-unlink', unlinkAliasMock],
    ['a moved', 'mock-profile-repoint', repointAliasMock],
  ])('%s alias takes the rows the route names off their shared voice (#6283)', async (_, button, mock) => {
    /* A move needs a row to move the alias to. */
    const characters = [
      { id: 'eliza', name: 'Eliza', role: '', color: 'narrator' },
      { id: 'other', name: 'Other', role: '', color: 'peach' },
    ];
    getBookStateMock.mockImplementation(async (id: string) =>
      bookStateFor(id, null, { cast: { characters } }),
    );
    const store = makeStore();
    openAt(store, 'A');
    renderLayoutAt(store, 'A');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    const eliza = () => store.getState().cast.characters.find((c) => c.id === 'eliza')!;
    act(() => {
      store.dispatch(
        castActions.updateCharacter(
          { ...eliza(), voiceId: 'v', sharedVoiceId: 'v' },
          { routeBacked: true },
        ),
      );
      store.dispatch(uiActions.setOpenProfileId('eliza'));
    });
    mock.mockResolvedValueOnce({
      newCharacter: { id: 'liza', name: 'Liza', role: '', color: 'narrator' },
      impactedChapters: [],
      alreadyPresent: false,
      leftShare: ['eliza'],
    });
    fireEvent.click(await screen.findByTestId(button));
    await waitFor(() => expect(eliza().ownVoiceId).toBe('v'));
    expect(eliza().sharedVoiceId).toBeUndefined();
  });
});

describe('Layout — a full read issued before the gate cleared never lands stale (plan 291, #4031 rounds 2-3)', () => {
  const eliza = { id: 'eliza', name: 'Eliza', role: '', color: 'narrator' };
  const kestrel = { id: 'kestrel', name: 'Kestrel', role: '', color: 'peach' };
  const yuri = { id: 'yuri', name: 'Yuri', role: '', color: 'peach' };
  const line = (text: string, characterId: string) => ({ id: 1, chapterId: 1, characterId, text });
  type Disk = Record<string, { cast: unknown[]; sentences: unknown[] }>;
  let disk: Disk;
  let busyKinds: string[];
  /* A held read answers with what `answer` gives when it is issued. */
  let holds: Array<{ id: string; answer?: (id: string) => unknown }>;
  const held: Array<{ id: string; release: () => void }> = [];
  const read = (id: string) =>
    bookStateFor(id, null, {
      cast: { characters: disk[id].cast },
      manuscriptEdits: { sentences: disk[id].sentences },
    });
  beforeEach(() => {
    held.length = 0;
    holds = [];
    busyKinds = [];
    getBookStateMock.mockImplementation(async (id: string) => {
      const h = holds.findIndex((x) => x.id === id);
      if (h < 0) return read(id);
      const [{ answer }] = holds.splice(h, 1);
      const pre = answer ? answer(id) : read(id);
      await new Promise<void>((release) => held.push({ id, release }));
      return pre;
    });
    getBookBusyMock.mockImplementation(async () => busyKinds);
    putBookStateMock.mockReset();
    putBookStateMock.mockResolvedValue(undefined);
  });
  afterEach(() => {
    getBookBusyMock.mockImplementation(async () => []);
  });
  const castPuts = (from: number, bookId: string) =>
    putBookStateMock.mock.calls
      .slice(from)
      .filter(([id, req]) => id === bookId && (req as { slice: string }).slice === 'cast')
      .map(([, req]) => ((req as { patch: { characters: Array<{ id: string }> } }).patch.characters ?? []).map((c) => c.id));
  const texts = (store: ReturnType<typeof makeStore>) => store.getState().manuscript.sentences.map((x) => x.text);

  it("the stale full read keeps the gate's roster in the slice, and no PUT carries the stale roster", async () => {
    disk = { A: { cast: [eliza], sentences: [line('v0', 'eliza')] } };
    const store = makeStore([persistenceMiddleware, castGateMiddleware]);
    openAt(store, 'A');
    renderLayoutAt(store, 'A');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    await waitFor(() => expect(texts(store)).toEqual(['v0']));
    const seenTexts: string[][] = [];
    store.subscribe(() => seenTexts.push(texts(store)));

    /* A re-analysis of A is under way. */
    busyKinds = ['analysis'];
    act(() => {
      store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    });
    /* Layout re-reads A (a stale refusal, say) while the run still holds it:
       the read answers with the pre-persist cast and attributions, and is
       held. */
    const before = getBookStateMock.mock.calls.length;
    holds.push({
      id: 'A',
      answer: (id) =>
        bookStateFor(id, null, { cast: { characters: [eliza] }, manuscriptEdits: { sentences: [line('v-stale', 'eliza')] } }),
    });
    act(() => {
      store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'A' }));
    });
    await waitFor(() => expect(held).toHaveLength(1));

    /* The run persists its rows and its attributions, then ends; the gate
       reads and clears. */
    disk.A = { cast: [eliza, kestrel], sentences: [line('v1', 'kestrel')] };
    busyKinds = [];
    await waitFor(() => expect(store.getState().cast.analysisEra?.A).toBeUndefined(), { timeout: 10_000 });
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['eliza', 'kestrel']);
    expect(getBookStateMock.mock.calls.length).toBe(before + 2);

    /* The held, stale full read lands now: it is overtaken, so Layout reads
       again — once — instead of hydrating any of it. */
    const putsBefore = putBookStateMock.mock.calls.length;
    await act(async () => {
      held[0].release();
    });
    await waitFor(() => expect(texts(store)).toEqual(['v1']));
    await waitFor(() => expect(store.getState().bookMeta.needsFullRead?.A ?? 0).toBe(0));
    expect(getBookStateMock.mock.calls.length).toBe(before + 3);
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['eliza', 'kestrel']);
    for (const t of seenTexts) expect(t).not.toContain('v-stale');

    /* The next whole-slice saves carry the run's rows and attributions. */
    act(() => {
      store.dispatch(castActions.renameCharacter({ characterId: 'eliza', name: 'Eliza Vane' }));
      store.dispatch(manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId: 1, characterId: 'eliza' }));
    });
    const puts = () => putBookStateMock.mock.calls.slice(putsBefore);
    await waitFor(() => expect(puts().map(([, req]) => (req as { slice: string }).slice)).toEqual(expect.arrayContaining(['cast', 'manuscript'])));
    for (const ids of castPuts(putsBefore, 'A')) expect(ids).toEqual(['eliza', 'kestrel']);
    for (const [, req] of puts()) {
      const r = req as { slice: string; patch: { sentences?: Array<{ text: string }> } };
      if (r.slice === 'manuscript') expect(r.patch.sentences?.map((x) => x.text)).toEqual(['v1']);
    }
  }, 20_000);

  it("X -> Y -> X inside the gate's read: no cast PUT for X carries Y's roster", async () => {
    disk = {
      X: { cast: [eliza], sentences: [line('x0', 'eliza')] },
      Y: { cast: [yuri], sentences: [line('y0', 'yuri')] },
    };
    const store = makeStore([persistenceMiddleware, castGateMiddleware]);
    openAt(store, 'X');
    renderLayoutAt(store, 'X');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('X'));
    await waitFor(() => expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['eliza']));

    /* X's run ends; the gate's own read of X is held. */
    busyKinds = ['analysis'];
    act(() => {
      store.dispatch(castActions.latchAnalysisEra({ bookId: 'X' }));
    });
    disk.X = { cast: [eliza, kestrel], sentences: [line('x1', 'kestrel')] };
    holds.push({ id: 'X' });
    busyKinds = [];
    await waitFor(() => expect(held.map((h) => h.id)).toEqual(['X']), { timeout: 10_000 });

    /* Y, then back to X: Layout's read of X goes out before the gate's
       read lands and clears, and answers the pre-persist book. */
    openAt(store, 'Y');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('Y'));
    await waitFor(() => expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['yuri']));
    holds.push({
      id: 'X',
      answer: (id) =>
        bookStateFor(id, null, { cast: { characters: [eliza] }, manuscriptEdits: { sentences: [line('x0', 'eliza')] } }),
    });
    openAt(store, 'X');
    await waitFor(() => expect(held.map((h) => h.id)).toEqual(['X', 'X']));

    /* The gate's read lands with the slices holding Y: it hydrates nothing
       and clears X's era. Then Layout's overtaken read of X lands. */
    const putsBefore = putBookStateMock.mock.calls.length;
    await act(async () => {
      held[0].release();
    });
    await waitFor(() => expect(store.getState().cast.analysisEra?.X).toBeUndefined());
    await act(async () => {
      held[1].release();
    });
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('X'));
    await waitFor(() => expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['eliza', 'kestrel']));

    act(() => {
      store.dispatch(castActions.renameCharacter({ characterId: 'eliza', name: 'Eliza Vane' }));
    });
    await waitFor(() => expect(castPuts(putsBefore, 'X').length).toBeGreaterThan(0));
    for (const ids of castPuts(putsBefore, 'X')) expect(ids).not.toContain('yuri');
  }, 20_000);
});

describe("Layout — Confirm's voice-match waits for an editable cast (plan 291, #4031 Task 12, item 13)", () => {
  /* The match's result is a persisted action (applyVoiceMatches). While the
     cast is read-only the match is skipped and its once-guard stays unspent, so
     it runs once after the gate's re-hydrate. */
  const eliza = { id: 'eliza', name: 'Eliza', role: '', color: 'narrator' };
  let busyKinds: string[];
  beforeEach(() => {
    busyKinds = ['analysis'];
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    getBookBusyMock.mockImplementation(async () => busyKinds);
    putBookStateMock.mockReset();
    putBookStateMock.mockResolvedValue(undefined);
  });
  afterEach(async () => {
    getBookBusyMock.mockImplementation(async () => []);
    await new Promise((resolve) => setTimeout(resolve, 600));
  });
  const matchFor = (voiceId: string) => ({
    matches: [
      {
        characterId: 'eliza',
        candidates: [{ voiceId, fromBookId: 'Z', fromCharacterId: 'z', fromBookTitle: 'Zed', score: 0.9, factors: [] }],
      },
    ],
  });

  it('item 13: the Confirm voice-match skips while read-only, does not arm its once-guard, and runs once after the re-hydrate', async () => {
    matchVoicesMock.mockReset();
    matchVoicesMock.mockResolvedValue(matchFor('v-after'));
    const store = makeStore([persistenceMiddleware, castGateMiddleware]);
    openAt(store, 'A');
    act(() => {
      store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    });
    renderLayoutAt(store, 'A');
    /* The slices hold A's cast, yet the run is on: no match. */
    await waitFor(() => expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['eliza']));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(matchVoicesMock).not.toHaveBeenCalled();

    /* The run ends: the gate re-reads the cast and releases it. */
    busyKinds = [];
    await waitFor(() => expect(store.getState().cast.analysisEra?.A).toBeUndefined(), { timeout: 10_000 });
    await waitFor(() => expect(matchVoicesMock).toHaveBeenCalledTimes(1));
    expect(matchVoicesMock).toHaveBeenCalledWith({
      bookId: 'A',
      characters: [expect.objectContaining({ id: eliza.id })],
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(matchVoicesMock).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('item 13 (Task-11 state): a voice-match while read-only produces no PUT and one toast', async () => {
    /* A match that was already answering when the gate came up. */
    const store = makeStore([persistenceMiddleware, castGateMiddleware]);
    openAt(store, 'A');
    act(() => {
      store.dispatch(
        manuscriptSlice.actions.hydrateFromBookState({
          state: { bookId: 'A', manuscriptId: 'mA', title: 'Book A' } as never,
          sentences: null,
        }),
      );
      store.dispatch(castActions.hydrateCharacters([eliza as never]));
      store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    });
    act(() => {
      store.dispatch(castActions.applyVoiceMatches(matchFor('v-late') as never));
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(putBookStateMock.mock.calls.filter(([, req]) => (req as { slice: string }).slice === 'cast')).toEqual([]);
    expect(store.getState().notifications.toasts).toHaveLength(1);
    expect(store.getState().notifications.toasts[0].message).toMatch(/Re-analysis running/);
  });
});

describe('Layout — one app-level status region for the paused-edits banner (plan 291, #4031)', () => {
  const MESSAGE = 'Re-analysis running — cast edits are paused';
  const running = {
    bookId: 'A',
    manuscriptId: 'mns_A',
    phaseId: 0,
    phaseLabel: 'x',
    phaseProgress: 0,
    remainingMs: null,
    lastTickAt: 0,
    state: 'running' as const,
  };
  const regions = () => screen.getAllByRole('status').filter((el) => el.className.includes('sr-only'));
  const announcing = () => regions().filter((el) => el.textContent === MESSAGE);

  it('exactly one status region announces the message, with the drawer open over Cast, and it survives the toggle', async () => {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    const store = makeStore();
    openAt(store, 'A');
    act(() => {
      store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
      store.dispatch(analysisActions.applyExternalAnalysisSnapshot(running as never));
      store.dispatch(uiActions.setOpenProfileId('eliza'));
    });
    renderLayoutAt(store, 'A');
    await waitFor(() => expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['eliza']));
    /* the drawer is open over the view, and holds no region of its own */
    await waitFor(() => expect(document.querySelector('[data-tour-id="profile-drawer"]')).not.toBeNull());
    expect(document.querySelector('[data-tour-id="profile-drawer"] [role="status"]')).toBeNull();
    expect(announcing()).toHaveLength(1);
    const region = announcing()[0];

    act(() => {
      store.dispatch(analysisActions.applyExternalAnalysisSnapshot(null));
    });
    expect(announcing()).toHaveLength(0);
    expect(regions().filter((el) => el === region)).toHaveLength(1);
    expect(region).toBeEmptyDOMElement();
  });
});

describe('Layout -- a manual prior-book link settling after a book switch (review pass 3, H)', () => {
  beforeEach(() => {
    profileDrawerStub.on = true;
    linkPriorMock.mockReset();
  });
  afterEach(() => {
    cleanup(); // unmount while the media stubs are still in place
    vi.restoreAllMocks();
    profileDrawerStub.on = false;
  });

  const linked = { matchedFrom: { bookId: 'B', characterId: 'eliza', bookTitle: 'Book B', confidence: 1, byHand: true }, voiceId: 'linked-voice' };

  async function openAndClickLink() {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    const store = makeStore();
    openAt(store, 'A');
    renderLayoutAt(store, 'A');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    act(() => { store.dispatch(uiActions.setOpenProfileId('eliza')); });
    let settle!: (v: unknown) => void;
    linkPriorMock.mockReturnValue(new Promise((r) => (settle = r)));
    fireEvent.click(await screen.findByTestId('mock-profile-link-prior'));
    await waitFor(() => expect(linkPriorMock).toHaveBeenCalled());
    return { store, settle };
  }

  /* Plan 317 — the answer says what the row has now; the page takes it, then the link. */
  it.each(['generated', 'tuned', 'locked'] as const)(
    'takes the answer over for a %s row',
    async (voiceState) => {
      getBookStateMock.mockImplementation(async (id: string) =>
        bookStateFor(id, null, {
          cast: { characters: [{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator', voiceId: 'own', voiceState, ttsEngine: null }] },
        }),
      );
      const store = makeStore();
      openAt(store, 'A');
      renderLayoutAt(store, 'A');
      await waitFor(() => expect(store.getState().cast.characters[0]?.voiceId).toBe('own'));
      act(() => { store.dispatch(uiActions.setOpenProfileId('eliza')); });
      const saved = voiceState !== 'locked';
      linkPriorMock.mockResolvedValue({
        matchedFrom: { bookId: 'B', characterId: 'eliza', bookTitle: 'Book B', confidence: 1, ...(saved ? { byHand: true } : {}) },
        voiceId: saved ? 'linked-voice' : 'own',
        castVoices: [saved ? { id: 'eliza', voiceId: 'linked-voice', ttsEngine: 'qwen' } : { id: 'eliza', voiceId: 'own' }],
      });
      await act(async () => { fireEvent.click(await screen.findByTestId('mock-profile-link-prior')); });
      const row = store.getState().cast.characters[0];
      expect(row.voiceId).toBe(saved ? 'linked-voice' : 'own');
      expect(row.ttsEngine ?? null).toBe(saved ? 'qwen' : null);
      expect(row.matchedFrom?.bookId).toBe(saved ? 'B' : undefined);
    },
  );

  it('mirrors the link into the cast while its book is still the open one', async () => {
    const { store, settle } = await openAndClickLink();
    await act(async () => { settle(linked); });
    expect(store.getState().cast.characters.find((c) => c.id === 'eliza')?.matchedFrom?.bookId).toBe('B');
  });

  it('does not write it into a different book that was opened meanwhile (its next autosave would save it)', async () => {
    const { store, settle } = await openAndClickLink();
    act(() => {
      store.dispatch(manuscriptActions.uploadComplete({ manuscriptId: 'mns_other', title: 'Other', format: 'plaintext', wordCount: 0, sourceText: '' } as never));
    });
    await act(async () => { settle(linked); });
    const row = store.getState().cast.characters.find((c) => c.id === 'eliza');
    expect(row?.matchedFrom).toBeUndefined();
    expect(row?.voiceId).not.toBe('linked-voice');
  });
});

/* #4961 M2 — the Coqui text-splitting notice rides /health into TtsNoticeBanner,
   which Layout must mount with `coquiExtras` wired from the sidecar health. The
   banner's own tests render it directly, so deleting the mount (or the prop) would
   leave them green; pin it in the source. */
describe('Layout mounts the Coqui extras notice (#4961)', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'components', 'layout.tsx'), 'utf8');

  it('renders <TtsNoticeBanner> with coquiExtras from the sidecar health', () => {
    const mount = source.indexOf('<TtsNoticeBanner');
    expect(mount, 'Layout must mount TtsNoticeBanner').toBeGreaterThan(-1);
    const props = source.slice(mount, source.indexOf('/>', mount));
    expect(props).toContain('coquiExtras={ttsLifecycle.sidecarHealth?.coquiExtras ?? null}');
  });
});

/* #2131 — the Whisper pill's "failed to load" state is driven only by this prop.
   The badge's own tests render it directly, so pin the wiring in the source. */
describe('Layout wires the ASR load failure into the status pill (#2131)', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'components', 'layout.tsx'), 'utf8');

  it('renders <AsrStatusBadge> with loadFailed from the hook', () => {
    const mount = source.indexOf('<AsrStatusBadge');
    expect(mount, 'Layout must mount AsrStatusBadge').toBeGreaterThan(-1);
    const props = source.slice(mount, source.indexOf('/>', mount));
    expect(props).toContain('loadFailed={ttsLifecycle.asr.loadFailedModel != null}');
  });
});

/* #4961 N3 — the install runs BEFORE the sidecar starts, so on a view with no book
   a Gemini default has no engine pill and nothing resident: `showTtsControls` is
   false. The extras notice must still mount, or the "installing" line never shows. */
describe('Layout shows the Coqui extras notice for a Gemini default with nothing resident (#4961 N3)', () => {
  afterEach(() => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({ status: 'unreachable', url: '(test)' });
  });

  it('renders the installing line on the books view', async () => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({
      status: 'unreachable',
      url: '(test)',
      coquiExtras: { status: 'installing', message: 'Adding the Coqui text-splitting packages for the N3 test.' },
    } as never);
    const store = makeStore();
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('gemini-2.5-flash'));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    expect(await screen.findByText(/Adding the Coqui text-splitting packages for the N3 test/)).toBeInTheDocument();
    expect(screen.queryByTestId('status-pill')).toBeNull(); // no engine pill: the gate alone would hide the banner
  });
});

/* #2131 — the Whisper load-failure row is state, not a TTS Load/Stop notice, so
   it must show with ASR QA off and with no engine pill on screen. */
describe('Layout mounts the banner for a Whisper model load failure (#2131)', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'components', 'layout.tsx'), 'utf8');

  afterEach(() => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({ status: 'unreachable', url: '(test)' });
  });

  it('gates the mount on the failure to show and wires both props', () => {
    const mount = source.indexOf('<TtsNoticeBanner');
    expect(mount, 'Layout must mount TtsNoticeBanner').toBeGreaterThan(-1);
    const gate = source.slice(source.lastIndexOf('{(showTtsControls', mount), mount);
    expect(gate).toContain('ttsLifecycle.asr.loadFailureToShow');
    const props = source.slice(mount, source.indexOf('/>', mount));
    expect(props).toContain('asrLoadFailedModel={ttsLifecycle.asr.loadFailureToShow ?? null}');
    expect(props).toContain('onDismissAsrLoadFailure={ttsLifecycle.asr.dismissLoadFailure}');
  });

  it('renders the row on the books view with no engine pill, and dismisses it', async () => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      asrLoadFailedModel: 'basee-layout-2131',
    } as never);
    const store = makeStore();
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('gemini-2.5-flash'));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    expect(await screen.findByText(/basee-layout-2131/)).toBeInTheDocument();
    expect(screen.queryByTestId('status-pill')).toBeNull(); // no engine pill: the new gate term is what mounts it
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss Whisper model notice' }));
    expect(screen.queryByText(/basee-layout-2131/)).not.toBeInTheDocument();
  });
});

describe('Layout — the voice-engine-down banner needs no TTS controls (#6426)', () => {
  afterEach(() => {
    vi.mocked(api.getSidecarHealth).mockImplementation(async () => ({
      status: 'unreachable',
      url: '(test)',
    }));
  });

  it('mounts on a book-less view with a cloud default engine when ttsDown is true', async () => {
    vi.mocked(api.getSidecarHealth).mockImplementation(async () => ({
      status: 'unreachable',
      url: '(test)',
      ttsDown: true,
    }));
    const store = makeStore();
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('gemini-3.1-flash'));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    expect(await screen.findByRole('button', { name: 'Restart voice engine' })).toBeInTheDocument();
    expect(screen.queryByText('Voice engines loaded:')).not.toBeInTheDocument();
  });

  it('passes ttsTripped through, so a trip offers no restart button', async () => {
    vi.mocked(api.getSidecarHealth).mockImplementation(async () => ({
      status: 'unreachable',
      url: '(test)',
      ttsDown: true,
      ttsTripped: true,
    }));
    const store = makeStore();
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('gemini-3.1-flash'));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    expect(await screen.findByText(/The voice engine is down/)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Restart voice engine' }),
    ).not.toBeInTheDocument();
  });

  it('passes ttsRamLimit through, so the banner names the RAM limit (#6775)', async () => {
    vi.mocked(api.getSidecarHealth).mockImplementation(async () => ({
      status: 'unreachable',
      url: '(test)',
      ttsDown: true,
      ttsTripped: true,
      ttsRamLimit: true,
    }));
    const store = makeStore();
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('gemini-3.1-flash'));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    expect(await screen.findByText(/reached its RAM limit/)).toBeInTheDocument();
  });
});

describe('Layout mounts the Whisper graphics card notice (#6319)', () => {
  afterEach(() => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({ status: 'unreachable', url: '(test)' });
  });

  it('renders the line with no engine pill on screen', async () => {
    vi.mocked(api.getSidecarHealth).mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      whisperGpu: { status: 'missing', message: 'Whisper needs one more download, layout test.' },
    });
    const store = makeStore();
    store.dispatch(accountSlice.actions.setDefaultTtsModelKey('gemini-2.5-flash'));

    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/books']}>
          <Routes>
            <Route path="/books" element={<Layout />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );

    expect(await screen.findByText(/one more download, layout test/)).toBeInTheDocument();
    expect(screen.queryByTestId('status-pill')).toBeNull();
  });

  it('re-reads health once an install has started', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'components', 'layout.tsx'), 'utf8');
    const mount = source.indexOf('<TtsNoticeBanner');
    const props = source.slice(mount, source.indexOf('/>', mount));
    expect(props).toContain('onWhisperInstallStarted={ttsLifecycle.refreshHealth}');
  });
});

/* #6891 — while the hold is on because of a delete, the cover says why. */
describe('Layout — the wait after a delete from My voices', () => {
  const REASON = 'Updating the cast after a voice was deleted…';
  const UNREADABLE = "Couldn't load this book. Go back to the library and open it again.";
  const readable = () =>
    bookStateFor('b1', null, { cast: { characters: [{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator', voiceUuid: 'lib-1' }] } });

  async function openBook() {
    getBookStateMock.mockResolvedValue(readable());
    const store = makeStore([persistenceMiddleware]);
    const open = () =>
      act(() => { store.dispatch(uiActions.openBook({ id: 'b1', status: 'complete' })); });
    open();
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(store.getState().cast.characters[0]?.voiceUuid).toBe('lib-1'));
    const yes = () =>
      store.dispatch(deleteLibraryVoiceFlow({ voiceUuid: 'lib-1', usageDigest: 'd-1' }) as never);
    return { store, open, yes };
  }

  it('gives no such notice for a 404 of a book that is not held', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getBookStateMock.mockResolvedValue(null);
    const store = makeStore([persistenceMiddleware]);
    act(() => { store.dispatch(uiActions.openBook({ id: 'b1', status: 'complete' })); });
    renderLayoutAt(store, 'b1');
    await waitFor(() => expect(getBookStateMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('book-loading')).toBeNull());
    expect(store.getState().notifications.toasts.map((t) => t.message)).not.toContain(UNREADABLE);
  });

  it('says why while a yes has no answer', async () => {
    const { yes } = await openBook();
    deleteVoiceLibraryMock.mockReturnValue(new Promise(() => {}));
    act(() => { void yes(); });
    const cover = await screen.findByTestId('book-loading');
    expect(await within(cover).findByText(REASON)).toBeInTheDocument();
    expect(within(cover).queryByText('Loading this book…')).toBeNull();
  });

  it.each([
    /* api.getBookState answers a 404 with null. */
    ['a 404', null],
    /* An answer the page cannot use is not retried. */
    ['an unusable answer', {}],
  ])('says the book could not be read on %s, and going back to the library works', async (_name, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store, open, yes } = await openBook();
    deleteVoiceLibraryMock.mockRejectedValue(new TypeError('Failed to fetch'));
    getBookStateMock.mockResolvedValue(answer);
    await act(async () => { await yes(); });
    const cover = await screen.findByTestId('book-loading');
    expect(await within(cover).findByText(UNREADABLE)).toBeInTheDocument();
    expect(within(cover).queryByText(REASON)).toBeNull();
    const notices = () => store.getState().notifications.toasts.filter((t) => t.message === UNREADABLE);
    expect(notices()).toHaveLength(1);

    act(() => { store.dispatch(uiActions.goHome()); });
    await waitFor(() => expect(notices()).toHaveLength(0));

    /* Opened again: the book is read again. */
    getBookStateMock.mockResolvedValue(bookStateFor('b1', null));
    open();
    await waitFor(() => expect(screen.queryByTestId('book-loading')).toBeNull());
  });
});

/* #6919 -- a folder that can never be read answers "in use" for ever. */
describe('Layout — a book that stays in use', () => {
  it('stops retrying, shows the sentence, and reads again on "Try again"', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sentence = "The book's state file could not be read right now.";
      getBookStateMock.mockRejectedValue(new BookInUseError(sentence));
      const store = makeStore();
      store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));
      renderLayoutAt(store, 'b1');
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(getBookStateMock).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId('book-in-use')).toHaveTextContent(sentence);

      getBookStateMock.mockResolvedValue(bookStateFor('b1', null));
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(getBookStateMock).toHaveBeenCalledTimes(6));
      await waitFor(() => expect(screen.queryByTestId('book-in-use')).toBeNull());
    } finally {
      vi.mocked(console.warn).mockRestore();
      vi.useRealTimers();
    }
  });

  it('takes "Loading this book…" away from the route under the sentence', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getBookStateMock.mockRejectedValue(new BookInUseError('In use.'));
      const store = makeStore();
      store.dispatch(uiActions.openBook({ id: 'b1', status: 'cast_pending' }));
      render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/books/b1/confirm']}>
            <Routes>
              <Route element={<Layout />}>
                <Route path="books/:bookId/confirm" element={<ConfirmRoute />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </Provider>,
      );
      expect((await screen.findAllByText('Loading this book…')).length).toBeGreaterThan(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(screen.getByTestId('book-in-use')).toHaveTextContent('In use.');
      expect(screen.queryByText('Loading this book…')).toBeNull();
    } finally {
      vi.mocked(console.warn).mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('Layout -- a drawer link or merge that takes a last voice is asked about (#6391)', () => {
  const QUESTIONS = [
    [{ books: 1 }, 'No other character uses this voice. This changes 1 book. Change it anyway?'],
    [{ books: 3 }, 'No other character uses this voice. This changes 3 books. Change it anyway?'],
    [
      { books: 2, unreadable: true },
      'Castwright could not read every book, so another character may use this voice. This changes 2 books. Change it anyway?',
    ],
  ] as const;
  const merge = { bookId: 'A', sourceId: 'eliza', targetId: 'other' };
  const link = { bookId: 'A', sourceCharacterId: 'eliza', targetBookId: 'B', targetCharacterId: 'eliza' };

  beforeEach(() => {
    profileDrawerStub.on = true;
    mergeCharactersMock.mockReset();
    linkPriorMock.mockReset();
  });
  afterEach(() => {
    cleanup(); // unmount while the media stubs are still in place
    vi.restoreAllMocks();
    profileDrawerStub.on = false;
  });

  async function openDrawer() {
    getBookStateMock.mockImplementation(async (id: string) => bookStateFor(id, null));
    const store = makeStore();
    openAt(store, 'A');
    renderLayoutAt(store, 'A');
    await waitFor(() => expect(store.getState().manuscript.bookId).toBe('A'));
    act(() => {
      store.dispatch(uiActions.setOpenProfileId('eliza'));
    });
    await screen.findByTestId('mock-profile-merge');
    return store;
  }
  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

  const ACTIONS = [
    ['merge', 'Merge', 'mock-profile-merge', mergeCharactersMock, merge, { characters: [] }],
    [
      'link',
      'Link',
      'mock-profile-link-prior',
      linkPriorMock,
      link,
      { matchedFrom: { bookId: 'B', characterId: 'eliza', bookTitle: 'Bee', confidence: 1 }, voiceId: 'eliza' },
    ],
  ] as const;

  describe.each(ACTIONS)('%s -- linked characters', (_name, _button, testId, request, _args, answer) => {
    it('says which linked characters changed too', async () => {
      const followers = { moved: [{ bookId: 'b3', title: 'Book Three', characterId: 'wren', name: 'Wren' }], kept: [], failed: [] };
      request.mockResolvedValueOnce({ ...answer, followers });
      const store = await openDrawer();
      fireEvent.click(screen.getByTestId(testId));
      await waitFor(() =>
        expect(store.getState().notifications.toasts.map((t) => t.message)).toContain(
          "Wren's voice also changed in Book Three.",
        ),
      );
    });
  });

  describe.each(ACTIONS)('%s', (_name, button, testId, request, args, answer) => {
    it.each(QUESTIONS)('asks once with %o, and the yes repeats the request', async (lastVoice, text) => {
      request.mockResolvedValueOnce({ lastVoice }).mockResolvedValueOnce(answer);
      const store = await openDrawer();
      fireEvent.click(screen.getByTestId(testId));
      const dialog = await screen.findByRole('dialog', { name: new RegExp(button) });
      expect(within(dialog).getByText(text)).toBeInTheDocument();
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
      fireEvent.click(within(dialog).getByRole('button', { name: button }));
      await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      expect(request.mock.calls).toEqual([[args], [{ ...args, confirmLastVoice: true }]]);
      await waitFor(() => expect(store.getState().ui.stage).toMatchObject({ openProfileId: null }));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('cancel sends nothing more and leaves the cast and the drawer as they were', async () => {
      request.mockResolvedValueOnce({ lastVoice: { books: 1 } });
      const store = await openDrawer();
      const before = store.getState().cast.characters;
      fireEvent.click(screen.getByTestId(testId));
      const dialog = await screen.findByRole('dialog', { name: new RegExp(button) });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await settle();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(request).toHaveBeenCalledTimes(1);
      expect(store.getState().cast.characters).toBe(before);
      expect(store.getState().ui.stage).toMatchObject({ openProfileId: 'eliza' });
    });
  });
});
