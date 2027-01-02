import { useEffect, useMemo, useRef, useState, Suspense, type ReactNode } from 'react';
import { useStore } from 'react-redux';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { DelayedSpinner } from './delayed-spinner';
import { BuildStamp } from './build-stamp';
import { useAppDispatch, useAppSelector, useAppSelectorShallow, type RootState } from '../store';
import { uiActions } from '../store/ui-slice';
import { takeCastVoices } from '../store/take-cast-voices';
import { sayFollowers } from '../store/say-followers';
import { castActions } from '../store/cast-slice';
import { declineMatchFlow } from '../store/decline-match-flow';
import { resetBookSlices } from '../store/reset-book-slices';
import { fetchAccountSettings, fetchAnalyzerCatalog } from '../store/account-slice';
import { configSlice, fetchConfig } from '../store/config-slice';
import { reportedTtsDevicesFrom } from '../lib/analyzer-endpoints';
import { fetchTourStatus } from '../store/tour-slice';
import {
  aggregateStreamsByBook,
  chaptersActions,
  forwardRegenChapters,
  selectActiveStreams,
  STALL_THRESHOLD_MS,
} from '../store/chapters-slice';
import { manuscriptActions } from '../store/manuscript-slice';
import { analysisActions, isStaleIncludeSnapshot, restoredModelPair } from '../store/analysis-slice';
import { castDesignActions } from '../store/cast-design-slice';
import {
  revisionsActions,
  selectActivePending,
  selectDriftGroupsByBook,
  scopeDriftGroupsByBook,
} from '../store/revisions-slice';
import { dismissDriftOp, acceptRevisionOp, rejectRevisionOp } from '../store/revisions-thunks';
import { startPreviewRegen, approvePreviewSideEffects, restoreUnrecordedPreview } from '../store/preview-thunks';
import { selectActivePreviewStub } from '../store/ui-slice';
import { isPreviewEntry } from '../store/preview-entry';
import { selectBookEditsLocked } from '../store/restructure-lock';
import { selectChapterRendering } from '../store/splice-slice';
import {
  beginFullRead,
  dropRetainedSaves,
  flushBookPersistence,
  learnSliceRevisions,
  landedFieldsSince,
  castWrittenSince,
  castEraClearedSince,
} from '../store/persistence-middleware';
import { selectHoldsBook, selectIsOpenBook, stageNamesBook } from '../store/open-book';
import {
  selectCastHeld,
  selectEditsGated,
  selectHeldBookId,
  selectLoadedBook,
} from '../store/loaded-book-slice';
import {
  handleCastIdentityBusy,
  rehydrateCastAfterAnalysis,
  selectCastReadOnly,
  mergeKeepingSaves,
  SAVE_FAILED_BEFORE_MERGE,
} from '../store/cast-gate';
import { CastEditsPausedStatus } from './cast-edits-paused-banner';
import { chapterHoldsAudio } from '../store/chapter-holds-audio';
import { selectUndesignedQwenCharacters } from '../store/voice-readiness-selectors';
import { libraryActions, findSeriesBookIds } from '../store/library-slice';
import { voicesActions } from '../store/voices-slice';
import { nextVoicesStamp } from '../store/voices-stamp';
import { changeLogActions } from '../store/change-log-slice';
import { bookMetaActions } from '../store/book-meta-slice';
import { notificationsActions } from '../store/notifications-slice';
import { listenProgressActions } from '../store/listen-progress-slice';
import { continueListeningActions } from '../store/continue-listening-slice';
import {
  buildChapterRegenEvent,
  buildCharacterRegenEvent,
  buildVoiceTuneEvent,
  buildVoiceLockEvent,
  buildNameChangeEvent,
} from '../lib/change-log';
import { api, ApiError, type SeriesRosterEntry } from '../lib/api';
import type { Chapter, Character, BookExportJob, Revision } from '../lib/types';
import { isSkippedNoTextChapter } from '../lib/skipped-chapter';
import { engineForModelKey } from '../lib/tts-models';
import { computeOverallProgress } from '../lib/analysis-progress';
import { renderedChaptersForCharacter } from '../lib/stale-chapters';
import { computeReanalyseProgress } from '../lib/reanalyse-progress';
import { shouldSurfaceColdBootAnalysisPill } from '../lib/analysis-pill-gate';
import { isNotAFailureHaltCode } from '../lib/analysis-phase-state';
import { filterLinkablePriorCandidates } from '../lib/prior-link-candidates';
import { setTierForCast } from '../lib/cast-tier';
import { borrowsVoiceLink } from '../lib/voice-status';
import { findCharacterForVoice } from '../lib/voice-character-link';
import { parseDuration } from '../lib/time';
import { stageToHash } from '../lib/router';
import {
  TopBar,
  summarizeStatus,
  type GenerationPillData,
  type AnalysisPillData,
  type DesignPillData,
  type ExportPillData,
  type StatusDetail,
} from './top-bar';
import { ModelControlPill } from './ModelControlPill';
import { AsrStatusBadge } from './AsrStatusBadge';
import { TtsNoticeBanner } from './tts-notice-banner';
import { WhatsNewBanner } from './whats-new-banner';
import { BulkReassignUndoBanner } from './bulk-reassign-undo-banner';
import { UpdateNotifierBanner } from './update-notifier-banner';
import { SettingsCorruptBanner } from './settings-corrupt-banner';
import { DuplicateBookRepairBanner } from './duplicate-book-repair-banner';
import { KokoroCpuBanner } from './kokoro-cpu-banner';
import { RepairReloadBlocked } from './repair-reload-blocked';
import { useTtsLifecycle, type TtsLifecycle } from '../lib/use-tts-lifecycle';
import { useSetupDiagnosis } from '../lib/use-setup-diagnosis';
import {
  selectEnginesInUse,
  selectDefaultTtsEngine,
  type EngineFamily,
} from '../store/engines-in-use-selector';
import { useTheme } from '../lib/use-theme';
import { useAccessibilitySettings } from '../lib/use-accessibility-settings';
import { useReverseLocalAnalyzerGuard } from '../hooks/use-reverse-local-analyzer-guard';
import { useLanguageGuard } from '../hooks/use-language-guard';
import { MiniPlayer } from './mini-player';
import { MatchDetailDrawer } from '../modals/match-detail';
import { RegenerateModal } from '../modals/regenerate';
import { StartGenerationModal } from '../modals/start-generation';
import { VoiceReadinessGateModal } from '../modals/voice-readiness-gate';
import { CloneReadinessGateModal } from '../modals/clone-readiness-gate';
import { CharacterRegenerateModal } from '../modals/character-regenerate';
import { DriftReportModal } from '../modals/drift-report';
import { ProfileDrawer } from '../modals/profile-drawer';
import { FixCharacterAudioModal } from '../modals/fix-character-audio';
import {
  DuplicateReviewModal,
  type DuplicateReviewPair,
} from '../modals/duplicate-review-modal';
import {
  detectDuplicateCandidates,
  type BookSeriesInfo,
  type DuplicateCandidate,
} from '../lib/cross-book-duplicates';
import { ReassignLinesModal, type ReassignSource } from '../modals/reassign-lines';
import { ConfirmDialog } from '../modals/confirm-dialog';
import { useLastVoiceAsk } from './use-last-voice-ask';
import type { LastVoice } from '../lib/last-voice-text';
import { QueueModalContainer } from '../modals/queue-modal';
import { loadQueue, enqueueQueueEntries } from '../store/queue-thunks';
import { selectGenerationActivityCount } from '../store/queue-slice';
import { importGenerationView, importUploadView } from '../routes/prefetch';
import { runProsodyPasses, buildProsodyProgressPayload, markProsodyUnfinished } from '../store/prosody-thunk';
import { prosodyActions } from '../store/prosody-slice';
import {
  selectAnalysisSubstage,
  selectBookHasForegroundWork,
  selectBookRestructuring,
} from '../store/analysis-substage-selectors';
import { shouldAutoTriggerProsody } from '../store/should-auto-trigger-prosody';
import { ToastStack } from './toast-stack';
import { TourOverlay } from './tour/tour-overlay';
import { RevisionDiffPlayer } from '../views/revision-diff';
import { RevisionTimelineModal } from './revision-timeline-modal';
import { IconRefresh, IconWarning } from '../lib/icons';
import { BOOK_READ_TIMEOUT_MS, attemptBoundMs, readWithRetry, retryDelayMs, within, BookInUseError } from '../lib/book-read';

/* Lifted from App.tsx's resultDialog state. Routes that need to surface a
   styled post-action dialog (e.g. BooksRoute after delete/reparse) pull
   showInfo/showError from outlet context.

   `ttsLifecycle` is the single source of truth for TTS pill state and the
   Load/Stop side-effects (plan 30). Layout owns the only `useTtsLifecycle()`
   call site; descendant views (Generation today, others as they arrive) read
   the same state via this context instead of spinning up a parallel /health
   poll. Routes that don't need TTS state ignore the field. */
export interface LayoutContext {
  showInfo: (args: {
    title: string;
    body: ReactNode;
    eyebrow?: string;
    primaryLabel?: string;
    onPrimary?: () => void;
    /** The book the primary action acts on: the button disables while it restructures. */
    restructureBookId?: string;
  }) => void;
  showError: (title: string, body: ReactNode, eyebrow?: string) => void;
  /* Plan 48: transient toast surface for stream / network errors.
     Coexists with showError (modal-level errors with a CTA) and
     <StaleAudioBanner/> (domain banner anchored under chapter audio).
     Routes call this when a SSE stream halts, an export 5xx fires,
     or any other "did anything happen?" signal needs surfacing
     without interrupting focus. dedupeKey collapses repeated pushes
     into a single timer-bumped toast. */
  pushToast: (args: {
    kind: 'error' | 'warn' | 'info';
    message: string;
    dedupeKey?: string;
  }) => void;
  ttsLifecycle: TtsLifecycle;
  /* fs-26 — open the per-character "Fix audio" modal, optionally pre-scoped to
     a single chapter + segment(s) (the Listen-view per-line re-record entry).
     Routes under the Outlet call this rather than mounting their own copy. */
  openFixCharacterAudio: (args: {
    characterId: string;
    preScoped?: { mode: 'remix' | 'rerecord'; chapterId: number; segmentIndices: number[] };
  }) => void;
  /* Prior-series roster for the currently-open book. Lazily fetched
     once per book — empty array until the fetch lands or if the book
     is a standalone / has no prior series-mates. Consumers (today:
     ProfileDrawer manual-link optgroup, ManuscriptView reassign
     picker) read this without spinning up their own /series-roster
     poll. */
  priorRoster: SeriesRosterEntry[];
  /* #6919 -- the page has stopped reading this book, which is in use: it is not loading. */
  bookInUse?: boolean;
}

/* #3395 pass 4, S2 — the per-book hydrate retries a failed getBookState with
   doubling backoff (2 s, 4 s, 8 s, … capped at 30 s) until it lands, showing
   one deduped notice meanwhile. Each read is bounded at 15 s
   (BOOK_READ_TIMEOUT_MS), and an expired read is handled as a rejection
   (#3426). Every other book-state reader is bounded the same way (#3967):
   ConfirmRoute, the Analysing view, the prosody trigger, the far-book read, the
   rebaseline modal, the restructure re-reads, the bulk duplicate review, the
   Voices foreign-cast read and the analysis-stream middleware's read. The
   helpers live in lib/book-read.ts. */
const REVISIONS_HYDRATE_FAILED_KEY = 'revisions-hydrate-failed';
/* #6919 -- reads of a book that answers "in use" before the page stops and asks. */
const BOOK_IN_USE_ATTEMPTS = 5;
/* #6891 — a read that is not retried, while the cast is held after a voice delete. */
const HELD_BOOK_UNREADABLE = "Couldn't load this book. Go back to the library and open it again.";

/* Plan 286, OD2 — the unreadable-revisions.json toast fires at most once per
   book per session. Module-level so it survives across every book-open
   effect run, not reset by a remount. */
const revisionsErrorToasted = new Set<string>();
/** Test-only. */
export function _resetRevisionsErrorToastedForTests(): void {
  revisionsErrorToasted.clear();
}

const BULK_POLL_MAX = 50; // server cap: 'Up to 50 bookIds per request' (routes/revisions.ts)
const loggedRevisionPollWarnings = new Set<string>();
function warnOnce(key: string, msg: string): void {
  if (loggedRevisionPollWarnings.has(key)) return;
  loggedRevisionPollWarnings.add(key);
  console.warn(msg);
}
/** Test-only. */
export function _resetRevisionPollWarningsForTests(): void {
  loggedRevisionPollWarnings.clear();
}

/* #3435 — the book the emotion-detection open trigger serves: the book open
   on Confirm or a Ready view, once the slices hold it (the loaded-book pair
   names it and carries its manuscriptId, #3519). Null on any other stage. */
function selectOpenProsodyBookId(s: RootState): string | null {
  const stage = s.ui.stage as { kind: string; bookId?: string };
  const id = stage.bookId ?? null;
  const { loadedBookId, loadedManuscriptId } = selectLoadedBook(s);
  return (stage.kind === 'confirm' || stage.kind === 'ready') &&
    id &&
    loadedBookId === id &&
    loadedManuscriptId
    ? id
    : null;
}

/* #4098 — the background emotion run yields to the user's own work on the book
   AND to a read-only book (its analysis runs, or the era is latched): the
   persistence gate drops every annotation it would apply, so the run would spend
   a whole-book LLM pass for nothing. */
const prosodyBookBlocked = (s: RootState, bookId: string): boolean =>
  selectBookHasForegroundWork(s, bookId) || selectCastReadOnly(s, bookId);

export function Layout() {
  /* #6391 -- the drawer's link and merge ask before a designed voice loses its last character. */
  const { askingLastVoice, lastVoiceDialog } = useLastVoiceAsk();
  const dispatch = useAppDispatch();
  const store = useStore<RootState>();
  const stage = useAppSelector((s) => s.ui.stage);
  const ui = useAppSelector((s) => s.ui);
  const userDisplayName = useAppSelector((s) => s.account.displayName);
  /* Drives the top-bar queue chip's visibility. Reflects real workspace queue
     entries when present, else the live generation run so the chip (the modal's
     entry point on non-Generate views) (below 412 px: the menu drawer's
     Generation queue row, #4879) stays reachable while a book generates
     via the reconcile-driven path, which writes no queue entry. */
  const queueCount = useAppSelector(selectGenerationActivityCount);
  /* Plan 89 C3 — `characters` and `chapters.chapters` are large arrays the
     Layout reads every render. Use shallow equality so unrelated slice mutations
     (e.g. a foreign book's drift poll bumping `revisions`, or a heartbeat tick
     into `analysis.activeStream`) don't force a full Layout re-render when the
     array identity is structurally unchanged. */
  const characters = useAppSelectorShallow((s) => s.cast.characters);
  const chapters = useAppSelectorShallow((s) => s.chapters.chapters);
  const activeStreams = useAppSelectorShallow(selectActiveStreams);
  const analysisStream = useAppSelector((s) => s.analysis.activeStream);
  const analysisSubstage = useAppSelector(selectAnalysisSubstage);
  const analyzerCatalog = useAppSelector((s) => s.account.analyzerCatalog ?? null);
  const designSnapshot = useAppSelector((s) => s.castDesign.active);
  const exportsByBookId = useAppSelector((s) => s.exports.byBookId);
  const exportsLinger = useAppSelector((s) => s.exports.linger);
  const driftGroupsByBook = useAppSelector(selectDriftGroupsByBook);
  const bookMetaSaved = useAppSelector((s) => s.bookMeta.saved);
  const pending = useAppSelector(selectActivePending);
  const manuscript = useAppSelector((s) => s.manuscript);
  const library = useAppSelector((s) => s.library);
  const voices = useAppSelector((s) => s.voices.voices);
  /* fe-16 — per-character render fallback engine for the profile drawer's
     Status pill (Qwen → Kokoro). Same map the cast view threads. */
  const renderedFallbackByCharacter = useAppSelector(
    (s) => s.cast.renderedFallbackByCharacter,
  );

  const stageKind = stage.kind;
  const bookId = (stage as { bookId?: string }).bookId ?? null;
  const view = stage.kind === 'ready' ? stage.view : null;
  /* Drawer is also reachable from the cast-confirmation stage — clicking a
     card on "Meet the cast" sets stage.openProfileId there, so we must read
     it from either stage variant. */
  const openProfileId =
    stage.kind === 'ready' || stage.kind === 'confirm' ? stage.openProfileId : null;

  /* Plan 286, Task 22 — which A/B player entry is open (server-owned
     revision or the client-only preview stub), and the revision it shows.
     Hooks at the component's top level, never inside the player's
     conditional render — a hook there would change the hook order whenever
     the player mounts (React's rules of hooks). */
  const openRevision = useAppSelector((s) => s.ui.openRevision);
  const shownRevision = useAppSelector((s): Revision | undefined => {
    const open = s.ui.openRevision;
    if (open?.kind === 'server') return selectActivePending(s).find((p) => p.id === open.revisionId);
    /* Pass 3 #1 — only the active book's stub; a stub for another book never renders. */
    if (open?.kind === 'preview-stub') return selectActivePreviewStub(s);
    return undefined;
  });
  const shownRendering = useAppSelector((s) =>
    bookId && shownRevision ? selectChapterRendering(s, bookId, shownRevision.chapterId) : false);
  /* Status pill and popover (OD28; pass 4 #6) — the stub stays reachable
     from the popover without entering the revisions cache (Invariant 6). */
  const previewStub = useAppSelector(selectActivePreviewStub);
  const previewRegen = useAppSelector((s) => s.ui.previewRegen);
  const revisionsCount = pending.length + (previewStub ? 1 : 0);

  /* Prefetch the lazy GenerationView chunk (routes/index.tsx loads it via
     React.lazy) once the user is inside a book OR any generation run is live,
     so opening the Generate view paints from cache instead of showing the
     route Suspense fallback while a cold chunk downloads — which reads as
     "stuck on Loading…" worst when the main thread is busy mid-generation.
     import() is idempotent (Vite dedupes to the same chunk the lazy awaits);
     the ref keeps it to a single fire. */
  const generationChunkWarmed = useRef(false);
  useEffect(() => {
    if (generationChunkWarmed.current) return;
    if (stageKind !== 'ready' && activeStreams.length === 0) return;
    generationChunkWarmed.current = true;
    void importGenerationView();
  }, [stageKind, activeStreams.length]);

  /* Same trick for the lazy UploadView chunk: warm it while the user sits on
     the library landing page, the page hosting the "New project" entry. The
     upload chunk graph is heavy (upload.tsx + manuscript-diff.tsx), so the
     first cold download otherwise stretches the "#/new" route Suspense
     fallback into a multi-second "Loading…". Gated on the books stage so it
     doesn't compete with first paint of any in-book view; one-shot via ref. */
  const uploadChunkWarmed = useRef(false);
  useEffect(() => {
    if (uploadChunkWarmed.current) return;
    if (stageKind !== 'books') return;
    uploadChunkWarmed.current = true;
    void importUploadView();
  }, [stageKind]);

  const matchCharacter = ui.matchDetailFor
    ? (characters.find((c) => c.id === ui.matchDetailFor) ?? null)
    : null;
  const matchVoice = matchCharacter
    ? (voices.find((v) => v.id === matchCharacter.voiceId) ?? null)
    : null;
  const profileCharacter = openProfileId
    ? (characters.find((c) => c.id === openProfileId) ?? null)
    : null;

  /* Series membership for the Drift Report's "This book / Series" toggle —
     derived from the already-loaded library scan (no server round-trip).
     `seriesAvailable` gates whether the toggle renders at all (a
     standalone book has nothing to expand to). */
  const driftSeriesBookIds = useMemo(
    () => findSeriesBookIds(library.authors, bookId),
    [library.authors, bookId],
  );
  const driftSeriesAvailable = driftSeriesBookIds.length > 1;

  /* Scope down to the active book (default) or its series before the
     per-book view is built, so the modal never receives — and never has to
     render — drift for books the user isn't looking at. Fixes the "375
     chapters flagged across 10 books" browser-hang report: the background
     cross-book poll (plan 83) fills `driftGroupsByBook` for the whole
     workspace by design; this is purely a render-time scope. */
  const scopedDriftGroupsByBook = useMemo(
    () => scopeDriftGroupsByBook(driftGroupsByBook, ui.driftReportScope, bookId, driftSeriesBookIds),
    [driftGroupsByBook, ui.driftReportScope, bookId, driftSeriesBookIds],
  );

  /* Zip the slice-level grouped drift selection with book titles + the
     active book's cast for the modal's `groupsByBook` prop. Memoised so
     unrelated re-renders don't break referential equality (the modal's
     `DriftGroupCard` is React.memo-wrapped — a stable group reference
     here is what lets it skip a render). */
  const driftGroupsByBookView = useMemo(
    () =>
      scopedDriftGroupsByBook.map((g) => ({
        bookId: g.bookId,
        /* bookMeta.saved is sparse (only books the user has actively
           opened/edited this session); library.books always carries a
           clean workspace-scan title. Fall through saved → library →
           raw bookId so cross-book drift cards don't show the slug. */
        bookTitle:
          bookMetaSaved[g.bookId]?.title ||
          library.books.find((b) => b.bookId === g.bookId)?.title ||
          g.bookId,
        characters: g.bookId === bookId ? characters : [],
        groups: g.groups,
      })),
    [scopedDriftGroupsByBook, bookMetaSaved, library.books, characters, bookId],
  );
  const profileVoice = profileCharacter
    ? (voices.find((v) => v.id === profileCharacter.voiceId) ?? null)
    : null;

  /* fe-8 — cross-book "Possible duplicate of …" chip in the profile drawer.
     Reuse the voices-view predicate (`detectDuplicateCandidates`) against the
     open book's voices + cast + the library's per-book series metadata. We
     only need the ONE candidate whose open-book side IS the character whose
     drawer is open. The foreign side's Character isn't hydrated here (it lives
     in another book's cast.json), so suppression falls back to the foreign
     Voice's own carried aliases/notLinkedTo — exactly the global-tab path the
     voices view relies on. `duplicateReviewOpen` mounts the modal; the foreign
     cast is hydrated on open so the modal's link/variant buttons enable. */
  const [duplicateReviewOpen, setDuplicateReviewOpen] = useState(false);
  const [foreignCast, setForeignCast] = useState<{ bookId: string; characters: Character[] } | null>(
    null,
  );
  const profileDuplicateCandidate = useMemo<DuplicateCandidate | null>(() => {
    if (!profileCharacter) return null;
    if (voices.length < 2 || library.books.length === 0) return null;
    const seriesByBookId = new Map<string, BookSeriesInfo>();
    for (const b of library.books) {
      seriesByBookId.set(b.bookId, {
        author: b.author,
        series: b.series,
        isStandalone: b.isStandalone,
      });
    }
    const charactersByBookId = new Map<string, Character[]>();
    if (bookId) charactersByBookId.set(bookId, characters);
    const candidates = detectDuplicateCandidates({
      library: voices,
      seriesByBookId,
      charactersByBookId,
    });
    /* Pick the candidate whose open-book side is the open-profile character.
       The open-book voice resolves via the character's voiceId (or its id). */
    const openVoiceId = borrowsVoiceLink(profileCharacter, characters)
      ? profileCharacter.id // #6243: the card is another character's
      : (profileVoice?.id ?? profileCharacter.voiceId ?? profileCharacter.id);
    return (
      candidates.find(
        (c) =>
          (c.a.voice.bookId === bookId && c.a.voice.id === openVoiceId) ||
          (c.b.voice.bookId === bookId && c.b.voice.id === openVoiceId),
      ) ?? null
    );
  }, [profileCharacter, profileVoice, voices, library.books, characters, bookId]);

  /* Orient the candidate so `near` is the open-book side and `far` is the
     other book. The chip + modal read `far` for the partner name/title. */
  const profileDuplicateOriented = useMemo(() => {
    if (!profileDuplicateCandidate) return null;
    const c = profileDuplicateCandidate;
    const aIsNear = c.a.voice.bookId === bookId;
    return { near: aIsNear ? c.a : c.b, far: aIsNear ? c.b : c.a };
  }, [profileDuplicateCandidate, bookId]);

  /* On chip-open, hydrate the FAR book's cast so the modal can resolve both
     characters and enable the link/variant actions. Mirrors the voices view's
     `hydrateForeignCast`, scoped to the single far book. */
  useEffect(() => {
    if (!duplicateReviewOpen || !profileDuplicateOriented) return;
    const farBookId = profileDuplicateOriented.far.voice.bookId;
    if (foreignCast?.bookId === farBookId) return;
    let cancelled = false;
    /* #3967 — bounded (BOOK_READ_TIMEOUT_MS), an expired read retried until it
       lands, and aborted on cleanup; an abort is a silent cancel. */
    const ctrl = new AbortController();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    readWithRetry((signal) => api.getBookState(farBookId, signal), ctrl.signal, timers)
      .then((res) => {
        if (cancelled) return;
        const cast = res?.cast?.characters ?? [];
        setForeignCast({ bookId: farBookId, characters: cast });
      })
      .catch((err) => {
        if (cancelled || (err as Error)?.name === 'AbortError') return;
        console.warn('[duplicate-review] foreign cast hydrate failed', (err as Error).message);
      });
    return () => {
      cancelled = true;
      ctrl.abort();
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, [duplicateReviewOpen, profileDuplicateOriented, foreignCast?.bookId]);

  /* Build the modal pair: near side from redux, far side from the hydrated
     foreign cast (resolved by the far voice's id). Far character stays null
     until hydration lands — the modal disables its actions + shows a loading
     hint in that window. */
  const duplicateReviewPair = useMemo<DuplicateReviewPair | null>(() => {
    if (!profileDuplicateOriented) return null;
    const { near, far } = profileDuplicateOriented;
    let farCharacter = far.character;
    if (!farCharacter && foreignCast?.bookId === far.voice.bookId) {
      farCharacter = findCharacterForVoice(far.voice, foreignCast.characters) ?? null;
    }
    return { a: near, b: { voice: far.voice, character: farCharacter } };
  }, [profileDuplicateOriented, foreignCast]);

  const duplicateReviewLoading =
    !!profileDuplicateOriented &&
    (!duplicateReviewPair?.b.character || foreignCast?.bookId !== profileDuplicateOriented.far.voice.bookId);

  const regenCharacter = ui.regenCharacterCtx
    ? (characters.find((c) => c.id === ui.regenCharacterCtx!.characterId) ?? null)
    : null;
  const activeBook = library.books.find((b) => b.bookId === bookId);
  /* Prefer the manuscript slice's title only when it actually reflects the
     book the user is looking at. When the user navigates from analysing
     Book A → generating Book B (via the global generation pill, say),
     the manuscript slice still holds Book A's title until the per-book
     disk hydrate below completes. Reading `manuscript.title` unguarded
     would render "A" on Book B's screen for the duration of that gap;
     anchoring on `manuscript.bookId === bookId` and falling back to the
     library entry keeps the top-bar honest. */
  const manuscriptMatchesBook = bookId != null && manuscript.bookId === bookId;
  const projectTitle =
    stageKind === 'upload' || stageKind === 'books'
      ? null
      : (manuscriptMatchesBook ? manuscript.title : null) || activeBook?.title || null;
  const trackChapter =
    ui.currentTrack != null ? (chapters.find((c) => c.id === ui.currentTrack) ?? null) : null;
  const trackIdx = trackChapter ? chapters.indexOf(trackChapter) : -1;
  /* #3507 — previous / next (and so auto-advance) go to the nearest chapter
     in that direction that was not skipped for having no text: it has no
     audio, so the player would error on it and never reach its end. */
  const hasTrackAudio = (c: Chapter) => !isSkippedNoTextChapter(c);
  const prevTrack =
    trackIdx >= 0 ? chapters.slice(0, trackIdx).reverse().find(hasTrackAudio) : undefined;
  const nextTrack =
    trackIdx >= 0 ? chapters.slice(trackIdx + 1).find(hasTrackAudio) : undefined;
  /* fs-15 / Task 4 — final listenable chapter for auto-finish.
     "Final listenable" = the LAST chapter satisfying
       !c.excluded && c.state === 'done' && parseDuration(c.duration) > 0.
     Computing via [...].reverse().find() avoids mutating the slice array. */
  const finalListenable =
    [...chapters].reverse().find(
      (c) => !c.excluded && c.state === 'done' && parseDuration(c.duration) > 0,
    ) ?? null;

  const [resultDialog, setResultDialog] = useState<{
    open: boolean;
    kind: 'info' | 'error';
    eyebrow?: string;
    title: string;
    body: ReactNode;
    primaryLabel?: string;
    onPrimary?: () => void;
    restructureBookId?: string;
  } | null>(null);
  /* Reassign Lines modal state — populated by the ProfileDrawer's
     unlink-alias callback after the server returns its `impactedChapters`
     payload (source.kind === 'unlink'), or by the roster/script-view entry
     points (source.kind === 'character' | 'selection'). Closing resets to
     null. */
  const [reassignSource, setReassignSource] = useState<ReassignSource | null>(null);
  /* Plan 286, Task 22 — A's audio is known to be gone for the SHOWN
     revision (a Reject that answered `no_previous_audio`), keyed by revision id so a
     stale flag never follows the player onto a different revision. */
  const [previousMissingFor, setPreviousMissingFor] = useState<string | null>(null);
  /* fs-26 — per-character "Fix audio" (loudness/re-record splice) modal.
     Holds the characterId opened from the ProfileDrawer; null = closed. */
  const [fixAudioFor, setFixAudioFor] = useState<string | null>(null);
  /* fs-26 — when opened from the Listen-view marker ("Fix this line") the modal
     is pre-scoped to one chapter + segment(s); null = the whole-character
     ProfileDrawer path. Cleared in lockstep with fixAudioFor on close. */
  const [fixAudioPreScoped, setFixAudioPreScoped] = useState<{
    mode: 'remix' | 'rerecord';
    chapterId: number;
    segmentIndices: number[];
  } | null>(null);
  const resultDialogLocked = useAppSelector((s) => selectBookEditsLocked(s, resultDialog?.restructureBookId));
  const showInfo: LayoutContext['showInfo'] = (args) =>
    setResultDialog({ open: true, kind: 'info', ...args });
  const showError: LayoutContext['showError'] = (title, body, eyebrow) =>
    setResultDialog({ open: true, kind: 'error', title, body, eyebrow });
  const pushToast: LayoutContext['pushToast'] = (args) =>
    dispatch(notificationsActions.pushToast(args));
  const openFixCharacterAudio: LayoutContext['openFixCharacterAudio'] = ({
    characterId,
    preScoped,
  }) => {
    setFixAudioPreScoped(preScoped ?? null);
    setFixAudioFor(characterId);
  };

  /* Redux → URL sync. Skip the first effect run so a deep-link mount
     (e.g. user opens #/books/abc/cast?chapter=5) doesn't race the route
     element's URL → Redux hydration and clobber back to '/'. After that,
     any dispatch that changes ui.stage gets pushed to the URL via
     react-router's navigate (replace semantics to match the old behavior). */
  const navigate = useNavigate();
  const location = useLocation();
  const skipFirst = useRef(true);
  /* Plan 102 — cold-boot hydrate of the workspace queue. One call per app
     mount; the modal re-fetches on every open to catch cross-tab mutations
     since we deliberately don't broadcast queue actions over BroadcastChannel
     in v1 (single-writer per-workspace contract holds). */
  useEffect(() => {
    dispatch(loadQueue()).catch((e: unknown) => {
      console.warn('[layout] initial loadQueue failed', e);
    });
  }, [dispatch]);
  useEffect(() => {
    if (skipFirst.current) {
      skipFirst.current = false;
      return;
    }
    const target = stageToHash(stage).slice(1);
    /* #5609 — the address bar, not `location`: a navigation is a transition, so while the new
       view's code loads `location` still names the old view, and a click back to that view
       would look like nothing to do. A memory router (tests) has no hash. */
    const current = window.location.hash.slice(1) || location.pathname + location.search;
    if (current !== target) navigate(target, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage]);

  /* Reset window scroll on hash-route change. React Router v6 does not
     restore scroll for hash routes by default and we never added a
     <ScrollRestoration>, so without this the scroll position from one
     view (e.g. the new-book upload form auto-scrolled to a deeper textarea)
     leaks into the next view's landing (e.g. confirm-cast loaded at
     scrollY ≈ 157, hiding the "Cast confirmation / Meet the cast" hero).
     Watches `location.pathname` so view-toggles within a book (manuscript
     → cast → listen, all under #/books/<id>/*) also re-anchor to the top
     instead of inheriting the previous view's scroll depth. */
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [location.pathname]);

  /* Account hydration — fetch user-level account settings once on mount so
     the avatar can show the persisted display name and book hydration can
     read defaults from the account slice. Fires once per app boot.
     #3084 P13 — the config slice is hydrated here too, so the GPU guards and the
     generation hold know the TTS card (tts.<engine>.device) in every session, not only
     after Advanced Settings was opened. */
  useEffect(() => {
    void dispatch(fetchAccountSettings());
    void dispatch(fetchTourStatus());
    void dispatch(fetchConfig());
    /* #3570 — endpoint names for every modelLabel() site (status popover, upload picker,
       phase chips) come from the catalog, which is otherwise only loaded by Settings.
       The server caches listings (30 s TTL) and bounds each source with a timeout. */
    void dispatch(fetchAnalyzerCatalog(undefined));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* fs-21 — boot-splash readiness gate. Probe setup readiness ONCE per app
     boot (`[]` deps — never re-fetch on navigation). While the probe is in
     flight `setupReady === null` and the splash below blocks the first paint.
     On resolve: `!ready` → redirect to #/setup (a harmless no-op if already
     there, so we don't read the current stage — Layout does NOT import
     `store`); `ready` → render normally. The boot fetch runs buildDiagnostics
     server-side (~2 s worst-case probe timeout); a failed probe fails OPEN so
     a flaky readiness endpoint never locks the user out of the app. */
  const [setupReady, setSetupReady] = useState<boolean | null>(null); // null = checking
  /* fs-21 wave 4 — shared diagnosis poller (also consumed by the Setup
     wizard). Drives the Status popover's four blocker diagnosis blocks and
     the "specific fix available" suppression on the TTS pill's Retry. */
  const { readiness: setupReadiness, refetch: refetchSetupDiagnosis } = useSetupDiagnosis();
  useEffect(() => {
    let cancelled = false;
    api
      .getSetupReadiness()
      .then((r) => {
        if (cancelled) return;
        setSetupReady(r.ready);
        // Redirecting to /setup when already there is a harmless no-op, so we
        // don't need to read the current stage (Layout does NOT import `store`).
        if (!r.ready) navigate('/setup', { replace: true });
      })
      .catch(() => {
        if (!cancelled) setSetupReady(true);
      }); // probe failure must not lock the app out
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Prior-series roster cache, keyed by source bookId. Fetched the
     first time we know there's an open book — feeds both the
     ProfileDrawer's "From prior books in this series" optgroup AND
     the manuscript-view reassign picker (so both surfaces share one
     /series-roster round-trip per book). Cached so subsequent surface
     opens within the same book don't refetch.
     Errors are stored as empty arrays so a failing fetch doesn't loop. */
  const [priorRosterByBook, setPriorRosterByBook] = useState<Map<string, SeriesRosterEntry[]>>(
    new Map(),
  );
  useEffect(() => {
    if (!bookId) return;
    if (priorRosterByBook.has(bookId)) return;
    let cancelled = false;
    void api
      .getSeriesRoster(bookId)
      .then((res) => {
        if (cancelled) return;
        setPriorRosterByBook((prev) => new Map(prev).set(bookId, res.characters));
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn('[series-roster] fetch failed', err);
        setPriorRosterByBook((prev) => new Map(prev).set(bookId, []));
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, priorRosterByBook]);

  /* Library hydration — fetch the on-disk workspace whenever the user
     returns to the books stage, and once at mount. */
  useEffect(() => {
    if (stageKind !== 'books' && library.loaded) return;
    let cancelled = false;
    api
      .getLibrary()
      .then((res) => {
        if (!cancelled) dispatch(libraryActions.hydrate(res));
      })
      .catch((err) => {
        console.error('[library] hydrate failed', err);
        dispatch(libraryActions.hydrateError({
          message: err instanceof Error ? err.message : String(err),
          status: err instanceof ApiError ? err.status : undefined,
          fromServer: err instanceof ApiError ? err.fromServer : false,
        }));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageKind]);

  /* Cold-boot active-analyses discovery — surfaces the top-bar
     AnalysisPill on the library route without requiring the user to
     navigate to the specific book's analysing route first to discover
     that there's a paused analysis on disk.

     Fires once at mount. The dispatched action (`hydrateColdBoot`)
     only writes when `analysis.activeStream === null`, so it safely
     loses to a live SSE if the analysing view's own effect runs first
     (e.g. cold-boot directly into `#/books/X/analysing`). Empty
     snapshots list → no-op. Mock mode returns an empty list. */
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve(api.getActiveAnalyses?.())
      .then((res) => {
        if (cancelled || !res) return;
        /* Fan the same snapshot list into two slices on one network
         round-trip: the analysis slice gets the freshest entry (drives
         the top-bar pill); the library slice gets the whole list
         (drives per-card "Paused — resume?" badges on the library
         home). Order matters: dispatch the library hydrate first so a
         visible badge never leads its top-bar pill by a render. */
        dispatch(libraryActions.hydratePausedSnapshots(res.snapshots));
        if (res.snapshots.length === 0) return;
        const top = res.snapshots[0];
        dispatch(
          analysisActions.hydrateColdBoot({
            bookId: top.bookId,
            manuscriptId: top.manuscriptId,
            bookTitle: top.bookTitle,
            engine: top.engine,
            phaseId: top.phaseId,
            phaseLabel: top.phaseLabel,
            phaseProgress: top.phaseProgress,
            remainingMs: null,
            lastTickAt: top.lastTickAt,
            state: top.state,
            haltReason: top.haltReason,
            haltCode: top.haltCode,
            kind: top.kind,
            subsetChapterIds: top.subsetChapterIds,
          }),
        );
      })
      .catch((err) => {
        console.warn('[analysis] cold-boot scan failed', err);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Cold-boot re-subscribe to an in-flight "Design full cast" job (the
     resilience the third status pill promises — analysis only rehydrates a
     frozen disk snapshot, so the design pill needs an actual re-attach). When
     a book is open, probe its design status; if a job is live, dispatch
     `resubscribe`, which the cast-design middleware turns into a bare SSE that
     replays `resume_from` and keeps ticking. Re-fires when the open book
     changes. No-op (in-memory only) on a server with no live job; the mock
     status always returns inactive. */
  const openBookId = stage.kind === 'ready' ? stage.bookId : null;
  useEffect(() => {
    if (!openBookId) return;
    let cancelled = false;
    void Promise.resolve(api.getCastDesignStatus?.(openBookId))
      .then((res) => {
        if (cancelled || !res?.active) return;
        dispatch(castDesignActions.resubscribe({ bookId: openBookId }));
      })
      .catch((err) => {
        console.warn('[cast-design] cold-boot probe failed', err);
      });
    void Promise.resolve(api.getSingleDesignStatus?.(openBookId))
      .then((st) => {
        if (cancelled || !st?.active) return;
        dispatch(castDesignActions.resubscribeSingle({ bookId: openBookId }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [openBookId, dispatch]);

  /* Voice library hydration — derived from every confirmed cast on disk.
     Re-fires when the active book or selected TTS engine changes so
     `source: 'current'` and the engine-specific ttsVoice labels are correct
     for the current UI state.

     ALSO re-fires as generation renders chapters: a bespoke Qwen voice's
     `generated` flag is derived server-side from rendered segments
     (collectRenderedQwenVoiceNames), and the cast Status column reads it to
     show "Designed" vs "Generated". `genProgress` sums the completed-chapter
     count across every active stream, so each rendered chapter (in ANY book —
     the concurrent-multibook invariant) bumps it and triggers a refetch, and
     the count drops when a stream clears on completion. Without this the table
     only refreshed on book/engine/stage change, so a voice generated while the
     user sat on the cast or voices view stayed "Designed" until they navigated
     away and back. */
  const ttsEngine = useAppSelector((s) => engineForModelKey(s.ui.ttsModelKey));
  /* P3 — true while the pre-generation tier prompt applies the chosen tier to
     the cast (setCastTier) before starting the run. */
  const [startGenBusy, setStartGenBusy] = useState(false);
  const genProgress = useAppSelector((s) =>
    Object.values(s.chapters.activeStreams).reduce((n, st) => n + st.done, 0),
  );
  useEffect(() => {
    let cancelled = false;
    const issuedAt = nextVoicesStamp();
    api
      .getVoices({ currentBookId: bookId ?? undefined, engine: ttsEngine })
      .then((res) => {
        if (!cancelled) dispatch(voicesActions.hydrate(res, issuedAt));
      })
      .catch((err) => {
        console.error('[voices] hydrate failed', err);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, stageKind, ttsEngine, genProgress]);

  /* Base-voice catalog — used by the Profile Drawer override picker and
     the Voices view's Base voices tab. Hydrate once at app start (the
     catalog is small and only changes when the sidecar's loaded model
     changes; we let the user re-hit the Voices tab to refresh it).
     Fire-and-forget — the picker shows a "Loading base voices…"
     placeholder when this hasn't completed yet. */
  useEffect(() => {
    let cancelled = false;
    api
      .getBaseVoices()
      .then((res) => {
        if (!cancelled) dispatch(voicesActions.hydrateBaseVoices(res.voices));
      })
      .catch((err) => {
        console.error('[voices] base catalog hydrate failed', err);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Plan 286, Task 18 (A7) — which book's arrival has already had its
     revisions re-read land, so the hydration effect below doesn't re-issue
     a `GET /state` for every stage change within the same book visit. Set
     only when a read actually lands (never on a cancelled one); cleared on
     every book change, declared ABOVE the hydration effect so it runs
     first on a book change (React runs a component's effects in
     declaration order) — a return to a book clears any old arrival's read
     and the hydration effect below always re-reads it. */
  const revisionsReadFor = useRef<string | null>(null);
  useEffect(() => {
    revisionsReadFor.current = null;
  }, [bookId]);
  /* #3784 PB — the manuscript each book's details were last read from. A
     full read of the open book keeps the details draft, the first read after
     opening it included: the persistence middleware clears the draft on a
     switch to a different book (#3754, #3782), so a draft that is still here
     was typed on this book. The one exception is a read of a different
     manuscript under the same id (#3784 P11-1): a book id is a slug, so a
     book deleted and re-imported under the same id can be a new book, and
     must not inherit the old book's draft. A file import mints a new
     manuscript id; a re-parse or a manuscript replace keeps it. A bundle
     import keeps the bundle's, so a book re-imported from its own bundle
     reads as the same manuscript: the delete itself clears the draft in this
     tab (#3784 P12-1), and another tab's delete plus bundle re-import is a
     known limitation (plan 289). Kept per book, not just for the last read,
     so a visit whose read never landed cannot hide a re-import. */
  const metaReadFor = useRef(new Map<string, string | undefined>());

  /* Plan 289 (D7) — a book marked `needsFullRead` (a save refused as stale, or
     a write the persistence middleware never saw) is read in full even when
     its slices are loaded. The mark is read from the store when a read is
     issued, not taken as a dependency of the hydration effect, so clearing it
     does not cancel the read that cleared it. A mark made while the open book
     has no full read under way bumps `fullReadTick`, which re-runs the
     hydration effect now. */
  const fullReadMarks = useAppSelector((s) => (bookId ? (s.bookMeta.needsFullRead?.[bookId] ?? 0) : 0));
  const [fullReadTick, setFullReadTick] = useState(0);
  const fullReadInFlight = useRef<string | null>(null);
  const marksFor = (id: string) => store.getState().bookMeta.needsFullRead?.[id] ?? 0;

  /* #3519 — the book whose full read landed empty. An empty read with nothing
     held stamps the pair (below), so the gate clears on the pair; this is what
     clears it while an upload's manuscript (no book id yet) leaves the pair
     naming no book: there is nothing for an edit to land in but this book.

     Anything rendered outside the gated view that can edit the held book
     (the profile drawer, the modals, the player) checks `editsGated` too. */
  const [emptyReadBookId, setEmptyReadBookId] = useState<string | null>(null);
  const editsGated = useAppSelector(
    (s) =>
      selectEditsGated(s) &&
      !(selectLoadedBook(s).loadedBookId === null && emptyReadBookId === bookId),
  );
  /* #6891 — only a delete from My voices holds the cast, so the cover can say so. */
  const castHeld = useAppSelector((s) => !!bookId && selectCastHeld(s, bookId));
  const [unreadableBookId, setUnreadableBookId] = useState<string | null>(null);
  const [inUseBook, setInUseBook] = useState<{ bookId: string; message: string } | null>(null);

  /* Per-book hydration. When the user opens a book whose redux state isn't
     populated (page refresh, library click on a previously analysed book, or
     library click on a book mid-analysis), fetch the on-disk .audiobook/*.json
     and seed each slice. */
  useEffect(() => {
    if (!bookId) return;
    if (stageKind !== 'analysing' && stageKind !== 'confirm' && stageKind !== 'ready') return;
    /* Short-circuit only when the slices already hold THIS book, as the
       loaded-book pair records it (#3519). Without that check, navigating from
       analysing Book A to generating Book B (e.g. the user clicks the global
       generation pill) would skip the disk hydrate and leave every per-book
       slice — manuscript title, chapters, cast, revisions, change log, book
       meta — pinned to Book A.

       The cast-non-empty leg only applies to confirm/ready: analysing
       legitimately starts with cast=[] and grows it via streamed Phase 0a
       cast-update events, so demanding cast there would re-fetch from disk
       mid-stream and clobber the live roster. Confirm/ready can't survive
       cast=[] (the views render "0 speaking characters detected"), so when
       manuscript hydrated but cast did NOT — analyseManuscript's `result`
       event landed with characters absent, or the streaming flow skipped
       the merge-characters path on a Phase 0 cache resume — fall through
       to the fetch so disk fills the gap. */
    const needsCast = stageKind === 'confirm' || stageKind === 'ready';
    const castReady = !needsCast || characters.length > 0;
    /* The pair starts empty after a reload, so that read is a full one even
       when the restored manuscript fields name this book. */
    const { loadedBookId } = selectLoadedBook(store.getState());
    const manuscriptReady =
      !!(loadedBookId === bookId && manuscript.manuscriptId && manuscript.title) && castReady;
    /* Plan 286 — revisions are server-owned: every arrival at a book re-reads
       them (one GET), so a take recorded while the user was away (#3397) — or a
       delete + re-import in another tab — is picked up. A stage change within
       the same book does not re-read (revisionsReadFor). The other slices keep
       their short-circuit. */
    if (manuscriptReady && revisionsReadFor.current === bookId && marksFor(bookId) === 0) return;
    /* Decided per read, after the flush below: a save that flush re-sends may
       be refused as stale and mark the book (plan 289, D7). */
    let revisionsOnly = manuscriptReady;
    let cancelled = false;
    /* #3395 pass 4, S2 (OD3) — a failed FULL load is retried with bounded
       backoff until it lands, with a notice shown while it can't. A failed
       revisions-only re-read is dropped silently instead (Task 18): the next
       30 s poll repairs it (on the ready stage; on Confirm and Analysing the
       next stage change does), and nothing else on this book was waiting on it.
       A read that has not settled in its attempt bound (15 s, doubling per retry
       to 60 s: attemptBoundMs) is treated as a failed read (#3426, #3967). */
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    /* The attempt's request, aborted on expiry and on cleanup so the hydrate
       never leaves two of its own reads of this book open (#3426). Every other
       mounted reader of the book (Confirm's entry re-read, the Analysing view,
       the prosody trigger, the far-book and rebaseline reads) bounds its own
       read the same way and aborts it on cleanup, so leaving one of those views
       leaves no read open (#3967). Exceptions: the prosody read is aborted on
       Layout unmount only, not on a book switch; the Restructure library
       re-read is bounded but not aborted (api.getLibrary takes no signal); and
       the analysis-stream middleware's read is aborted on expiry but not
       retried. */
    let readCtrl: AbortController | null = null;
    const boundTimers = new Set<ReturnType<typeof setTimeout>>();
    /* The notice belongs to this book's read: dismissed on cleanup, so it
       never carries over onto the next book (#3395 pass 5, minor c). */
    let failureNoticeShown = false;
    /* #6891 — set when a held book's full read ends without its rows. */
    let heldUnreadable = false;
    const giveUpIfHeld = (): void => {
      if (revisionsOnly || !selectCastHeld(store.getState(), bookId)) return;
      heldUnreadable = true;
      failureNoticeShown = true;
      setUnreadableBookId(bookId);
      dispatch(
        notificationsActions.pushToast({
          kind: 'warn',
          message: HELD_BOOK_UNREADABLE,
          dedupeKey: REVISIONS_HYDRATE_FAILED_KEY,
        }),
      );
    };
    const load = (attempt: number): void => {
      const requestSeq = store.getState().revisions.adoptSeq;
      const marks = marksFor(bookId);
      revisionsOnly = manuscriptReady && marks === 0;
      if (!revisionsOnly) fullReadInFlight.current = bookId;
      /* Plan 289 (D6) — a full read stamps its sequence before it is issued,
         so a save that lands while it is in flight wins over what it read. */
      const readSeq = revisionsOnly ? 0 : (dispatch(beginFullRead(bookId)) as unknown);
      const ctrl = new AbortController();
      readCtrl = ctrl;
      within(api.getBookState(bookId, ctrl.signal), attemptBoundMs(attempt), boundTimers, () => ctrl.abort())
        .then((res) => {
          if (cancelled) return;
          if (!revisionsOnly) {
            fullReadInFlight.current = null;
            /* The full read clears the marks made before it was issued; one
               made since means disk moved again, so read again. */
            dispatch(bookMetaActions.clearNeedsFullRead({ bookId, upTo: marks }));
            if (marksFor(bookId) > 0) {
              setFullReadTick((t) => t + 1);
              /* #3841 — a mark made since this read went out (a delete that
                 overtook it, a refused save) means what it read may already be
                 gone from disk: don't hydrate it, the re-read this triggers supersedes it. */
              return;
            }
          }
          if (attempt > 0) dispatch(notificationsActions.dismissByKey(REVISIONS_HYDRATE_FAILED_KEY));
          /* null = no persisted state for this book (mock fresh boot, or
             real backend hasn't seen this book yet). */
          if (res === null) {
            if (revisionsOnly) {
              /* Still confirm the (empty) read so this effect doesn't refetch
                 on every render. The full-reload branch below resets the
                 per-book slices when they hold another book (#3624);
                 there the library-fallback hydrate seeds bookMeta from
                 the library entry. */
              dispatch(revisionsActions.hydrate({ bookId, state: null, requestSeq }));
              revisionsReadFor.current = bookId;
            } else {
              /* #3624 — if the slices still hold ANOTHER book, reset them so
                 this book starts empty with its own identity stamped (edits
                 then persist to it, not get dropped by the gate). Read live;
                 a null identity means an in-flight upload of THIS book, so
                 leave the slices on their in-memory defaults. Non-persisted
                 actions only: the reset itself must never PUT (#3376).
                 #3519 — after a reload the restored id counts as held too
                 (selectHeldBookId). */
              const live = store.getState();
              const held = selectHeldBookId(live);
              /* Nothing held and no manuscript either (a fresh boot, or the
                 manuscript and cast cleared by a re-parse or a replace): the
                 reset names this book in the pair (and in the rows' record),
                 which writers ask. A re-parse leaves the old book's chapter
                 rows and change log behind, so they are emptied too, or the
                 stamp would name this book over them. A manuscript with no
                 book is an upload's. */
              const nothingAtAll =
                held === null &&
                live.loadedBook.loadedManuscriptId === null &&
                live.manuscript.manuscriptId === null;
              if (held !== null && held !== bookId) {
                resetBookSlices(dispatch, bookId);
              } else if (nothingAtAll) {
                dispatch(manuscriptActions.resetForBook(bookId));
                dispatch(changeLogActions.hydrateFromBookState(null));
                dispatch(
                  chaptersActions.hydrateFromBookState({
                    bookId,
                    chapters: [],
                    completedSlugs: [],
                    characters: [],
                  }),
                );
              }
              setEmptyReadBookId(bookId);
              giveUpIfHeld();
            }
            return;
          }
          if (!revisionsOnly) {
            /* #3421 — the flush above already re-sent any kept save of this book;
               one still kept was given up on again and its edit is reverted by
               this re-read, so it must not land later behind the user's back.
               A kept `state`-slice save that carries a base is not dropped
               (#3784 P2): it stays for the server to judge. Based whole-slice
               saves (cast, manuscript, changeLog) are dropped. */
            dispatch(dropRetainedSaves(bookId, true));
            /* #3916 — the same skip for a cast write made since this read went out
               (a voice match applied on Confirm): the roster it read predates that
               write, and hydrating it would wipe the applied match from the screen
               while disk holds it. The mark makes the re-read a full one; the tick runs it now
               (the mark alone can be batched with the clear above into no change).
               A KEPT cast save is gone by now (dropped above): only a save queued,
               in flight or landed since the stamp skips, and each re-read needs a
               fresh one, so this cannot loop.
               Plan 291 (#4031) — the same when the cast gate cleared the book's
               analysis era since this read was issued: the gate's own read is
               newer, and this one may predate the run's persist (its cast AND
               its sentence attributions), or land on slices that moved to
               another book meanwhile. None of it is hydrated; the re-read is
               issued after the clear, so it is never skipped. */
            if (
              typeof readSeq === 'number' &&
              ((dispatch(castWrittenSince(bookId, readSeq) as never) as unknown) === true ||
                (dispatch(castEraClearedSince(bookId, readSeq) as never) as unknown) === true)
            ) {
              dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
              setFullReadTick((t) => t + 1);
              return;
            }
            if (typeof readSeq === 'number') {
              dispatch(learnSliceRevisions(bookId, res.sliceRevisions, readSeq));
            }
            dispatch(
              manuscriptActions.hydrateFromBookState({
                state: res.state,
                sentences: res.manuscriptEdits?.sentences ?? null,
                wordCount: res.manuscript?.wordCount ?? null,
                format: res.manuscript?.format ?? null,
                // fs-58 — rehydrate the merge tombstone so re-analysis can't resurrect merged ids.
                mergedAwayKeys: res.manuscriptEdits?.mergedAwayKeys,
              }),
            );
            /* Always overwrite the cast slice from disk — including the empty
               case (a read a cast write has overtaken never gets here, #3916).
               A reparse deletes cast.json server-side, and without this
               the previous run's roster would survive in redux and the
               Analysing view's "Cast so far" pill would start at 24 instead
               of 0 as Phase 0a streams in fresh detections. Through
             `hydrateCharacters`, which is never persisted: this is the disk
             snapshot, not an edit (#3395 pass 4). */
            dispatch(castActions.hydrateCharacters(res.cast?.characters ?? []));
            /* fe-16 — per-character render fallback engine (Qwen → Kokoro). Empty
               map clears stale entries when a re-render dropped the fallback. */
            dispatch(castActions.setRenderedFallback(res.renderedFallbackByCharacter ?? {}));
            /* #2023 — orphaned-characterId render-time substitution. Empty map
               clears stale entries the same way its sibling above does. */
            dispatch(
              castActions.setOrphanedCharacterFallbacks(res.orphanedCharacterFallbacks ?? {}),
            );
            dispatch(
              chaptersActions.hydrateFromBookState({
                bookId,
                chapters: res.state.chapters,
                completedSlugs: res.completedSlugs ?? [],
                characters: res.cast?.characters ?? [],
                chapterCharacters: res.chapterCharacters,
                /* #3440 — raw→canonical attribution-id aliases from the same
                   book-state reconciliation; the slice maps raw SSE tick ids
                   through them so drifted characters keep their live row. */
                characterIdAliases: res.characterIdAliases,
                /* #2254 — chapters flagged paragraph-merged at import. */
                paragraphsMergedChapters: res.paragraphsMergedChapters,
                /* Plan 77 — book-state response now carries per-chapter
                   EBU R128 sidecar payloads. Older servers omit it; the
                   slice tolerates an undefined map by leaving each row's
                   `lufs` field undefined (no-data state in the report
                   card). */
                chapterLufs: res.chapterLufs,
                /* #650 — render-time sentence→speaker map per chapter so the
                   Generate view can flag chapters reassigned since they rendered.
                   Older servers omit it; the slice leaves the map empty and the
                   view falls back to the time-based heuristic. */
                renderedSpeakersByChapter: res.renderedSpeakersByChapter,
                /* #1105 — render-time sentence→textHash map per chapter so the Generate
                   view can flag chapters whose text was edited since they rendered.
                   Older servers/renders omit it; the slice leaves the map empty and the
                   view falls back to the time-based heuristic for text edits. */
                renderedTextByChapter: res.renderedTextByChapter,
                renderedInstructByChapter: res.renderedInstructByChapter,
                /* #3435 (decision F, O2) — the chapters whose analysis did not
                   finish, so the Generate view (which never reads book-state
                   itself) can give each its note and a Re-analyse control. */
                analysis: res.analysis,
              }),
            );
          }
          /* Always carry `bookId` — even when `res.revisions` is null (no
             revisions.json yet for a freshly-imported book) — so the slice's
             `hydrate` reducer has a bookId to adopt against. A null
             `res.revisions` still adopts: a different book (or a legacy
             book never written through the server-owned store) reads
             `fileId: null`, which the slice's ordering rule treats as the
             oldest possible value (#3395 pass 2, N1). */
          dispatch(revisionsActions.hydrate({ bookId, state: res.revisions ?? null, requestSeq }));
          revisionsReadFor.current = bookId;
          if (res.revisionsError && !revisionsErrorToasted.has(bookId)) {
            revisionsErrorToasted.add(bookId);
            /* Path-free by construction (Task 5: a fixed sentence, or the
               newer-schema upgrade sentence), so it is shown verbatim. */
            dispatch(
              notificationsActions.pushToast({
                kind: 'warn',
                message: res.revisionsError,
                dedupeKey: `revisions-unreadable-${bookId}`,
              }),
            );
          }
          if (revisionsOnly) return;
          dispatch(changeLogActions.hydrateFromBookState(res.changeLog ?? null));
          /* Editable Listen-view metadata: seed from state.json's editorial
             fields; when narratorCredit is absent the slice defaults to 'Castwright'. */
          dispatch(
            bookMetaActions.hydrateFromBookState({
              bookId,
              state: {
                title: res.state.title,
                author: res.state.author,
                series: res.state.series,
                narratorCredit: res.state.narratorCredit ?? null,
                genre: res.state.genre ?? null,
                publicationDate: res.state.publicationDate ?? null,
                description: res.state.description ?? null,
                notes: res.state.notes ?? null,
                prosodyEnabled: res.state.prosodyEnabled,
              },
              keepDraft:
                !metaReadFor.current.has(bookId) ||
                metaReadFor.current.get(bookId) === res.state.manuscriptId,
              /* #3827 — a details field a save landed on since this read was
                 stamped keeps its landed value (plan 289 C4). */
              landedFields:
                typeof readSeq === 'number'
                  ? (dispatch(landedFieldsSince(bookId, readSeq)) as unknown as string[])
                  : undefined,
            }),
          );
          metaReadFor.current.set(bookId, res.state.manuscriptId);

          /* Cold-boot rehydration for the top-bar AnalysisPill (plan 32, E2).
             If the server has an in-flight or paused/halted analysis for
             this book, restore the snapshot so the pill reappears even
             after a browser reload or full server restart. Returns null
             when there's no rehydratable state — we leave the slice
             alone in that case so opening a book with no analysis
             doesn't clobber another book's still-live pill. */
          api
            .getAnalysisState(bookId)
            .then((snap) => {
              if (cancelled) return;
              /* #3774 — the server reports no live subset run for this book, so an
                 include-origin snapshot for it is a stale copy to drop: the tab that
                 started the include closed mid-run and nothing else ever clears the
                 broadcast mirror, which would keep the Generate view's job-start
                 controls disabled until a reload. Only a copy that has gone quiet
                 (a live run's snapshot is ticked every few seconds): a book switch
                 between the click and the server registering the job must not drop
                 the include's own fresh snapshot. */
              if (!(snap?.kind === 'subset' && snap.state === 'running')) {
                if (
                  isStaleIncludeSnapshot(store.getState().analysis.activeStream, bookId, Date.now())
                ) {
                  dispatch(analysisActions.clearActiveStream());
                }
              }
              if (!snap) return;
              /* Don't resurrect a stale/terminal analysis pill for a book whose
                 cast is already confirmed — a lingering paused/halted snapshot
                 from an aborted or displaced run must not present a clickable
                 "Analysing" pill that resumes (and re-analyses) the book. Only a
                 genuinely-running analysis surfaces on a confirmed book. See the
                 2026-07-14 voice-strip incident. */
              if (!shouldSurfaceColdBootAnalysisPill(res.state.castConfirmed, snap.state)) return;
              dispatch(
                analysisActions.setActiveStream({
                  bookId,
                  manuscriptId: snap.manuscriptId,
                  bookTitle: res.state.title,
                  engine: snap.engine,
                  phaseId: snap.phaseId,
                  phaseLabel: snap.phaseLabel,
                  phaseProgress: snap.phaseProgress,
                  remainingMs: null,
                  lastTickAt: snap.lastTickAt,
                  state: snap.state,
                  haltCode: snap.haltCode,
                  haltReason: snap.haltReason,
                  /* Plan 32 D2: thread the subset discriminator + chapter ids
                   through to the pill so a cold-boot rehydrated subset retry
                   renders "Retrying N chapters" copy instead of the generic
                   phase label. */
                  kind: snap.kind,
                  subsetChapterIds: snap.subsetChapterIds,
                  /* #3774 — the server's record of what started the run. This
                     hydrate replaces the snapshot on every arrival at a book the
                     manuscript slice does not hold (a book switch, a reload, a
                     second tab); without it the Generate view's include
                     job-start block is lost. */
                  subsetOrigin: snap.subsetOrigin,
                  /* #5156 — lets a not-live analysing view name the reported
                     model after a reload. */
                  ...restoredModelPair(snap),
                  /* #3774 — rebuilt from the server's own answer, so the run is
                     registered; its `lastTickAt` is the SERVER's clock. */
                  serverConfirmed: true,
                }),
              );
            })
            .catch((err) => {
              console.warn('[analysis-state] cold-boot fetch failed:', err?.message);
            });

          /* Plan 47 — hydrate the per-book listen-progress bookmark so
             the Listen view's "Resume at MM:SS" pill renders on first
             paint. Null result clears any stale slice entry for this
             book (e.g. the file was deleted on disk). */
          api
            .getListenProgress(bookId)
            .then((progress) => {
              if (cancelled) return;
              dispatch(listenProgressActions.hydrate({ bookId, progress }));
            })
            .catch((err) => {
              console.warn('[listen-progress] hydrate skipped:', (err as Error).message);
            });
        }, (err) => {
          /* Leaving the book aborts the read: that rejection is not a failure. */
          if (cancelled) return;
          console.warn('[book-state] hydrate failed, retrying:', err?.message);
          fullReadInFlight.current = null;
          if (revisionsOnly) {
            console.warn('[book-state] revisions re-read failed; the 30 s poll repairs it on the ready stage, elsewhere the next stage change:', err?.message);
            return;
          }
          /* #6919 -- a folder that can never be read answers "in use" for ever. */
          if (err instanceof BookInUseError && attempt + 1 >= BOOK_IN_USE_ATTEMPTS) {
            dispatch(notificationsActions.dismissByKey(REVISIONS_HYDRATE_FAILED_KEY));
            setInUseBook({ bookId, message: err.message });
            return;
          }
          dispatch(
            notificationsActions.pushToast({
              kind: 'warn',
              message: "Couldn't load this book. Retrying — it will appear once it loads.",
              dedupeKey: REVISIONS_HYDRATE_FAILED_KEY,
            }),
          );
          failureNoticeShown = true;
          retryTimer = setTimeout(() => step(attempt + 1), retryDelayMs(attempt));
        })
        .catch((err) => {
          console.warn('[book-state] hydrate skipped:', err.message);
          if (!cancelled) giveUpIfHeld();
        });
    };
    /* #3395 pass 4, S3 — don't read disk while a write for this book is
       still queued or in flight: a quick Library round trip would read the
       snapshot from before it, then write that stale memory back over it.
       Sends anything queued now and waits for in-flight PUTs; `null` (or the
       bare action, in a store without the persistence middleware) means
       there is nothing to wait for. The wait is bounded at 15 s (#3426): on
       expiry the read is NOT issued (it would read disk from before the
       stalled save) and the whole step is retried. The late PUT is neither
       cancelled nor re-sent: the re-dispatch returns its running flight. */
    const step = (attempt: number): void => {
      const writes = dispatch(flushBookPersistence(bookId)) as unknown;
      if (!(writes instanceof Promise)) return load(attempt);
      within(writes, BOOK_READ_TIMEOUT_MS, boundTimers).then(
        () => {
          if (!cancelled) load(attempt);
        },
        () => {
          if (cancelled) return;
          if (manuscriptReady && marksFor(bookId) === 0) {
            console.warn('[book-state] save before the revisions re-read still in flight after 15 s; the 30 s poll repairs it on the ready stage, elsewhere the next stage change');
            return;
          }
          console.warn('[book-state] save before the re-read still in flight after 15 s, retrying');
          dispatch(
            notificationsActions.pushToast({
              kind: 'warn',
              message: "Couldn't load this book. Retrying — it will appear once it loads.",
              dedupeKey: REVISIONS_HYDRATE_FAILED_KEY,
            }),
          );
          failureNoticeShown = true;
          retryTimer = setTimeout(() => step(attempt + 1), retryDelayMs(attempt));
        },
      );
    };
    step(0);
    return () => {
      cancelled = true;
      fullReadInFlight.current = null;
      /* The next run reads again, so an earlier empty read no longer counts. */
      setEmptyReadBookId(null);
      setUnreadableBookId(null);
      setInUseBook(null);
      /* #6891 — the hold outlives this run: without a mark the next visit would not read. */
      if (heldUnreadable) dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
      readCtrl?.abort();
      if (retryTimer) clearTimeout(retryTimer);
      for (const t of boundTimers) clearTimeout(t);
      boundTimers.clear();
      if (failureNoticeShown) dispatch(notificationsActions.dismissByKey(REVISIONS_HYDRATE_FAILED_KEY));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, stageKind, fullReadTick]);

  /* Plan 289 (D7) — the open book was marked with no full read under way:
     read it now. Declared after the hydration effect, so a book opened with a
     mark already set is read by that effect's own first run. */
  useEffect(() => {
    if (fullReadMarks > 0 && fullReadInFlight.current !== bookId) setFullReadTick((t) => t + 1);
  }, [fullReadMarks, bookId]);

  /* Book-meta fallback hydration — covers the mock-mode path where
     getBookState rejects (no disk workspace) and the realer flow where the
     library lands before the per-book state fetch. Seeds saved[bookId] from
     the library entry the first time the user opens a book; the on-disk
     fetch above overwrites it with the authoritative state.json values when
     it lands. */
  /* Plan 89 C3 — library.books is a large array (one entry per book) that
     repaint-churns on every 30 / 120 s drift-poll fan-out. Shallow equality
     keeps the dependent bookMeta hydrate effect from refiring when no array
     element changed identity. */
  const libraryBooks = useAppSelectorShallow((s) => s.library.books);
  const bookMetaSavedKeys = useAppSelector((s) => Object.keys(s.bookMeta.saved).join('|'));
  useEffect(() => {
    if (!bookId || stageKind !== 'ready') return;
    if (bookMetaSavedKeys.split('|').includes(bookId)) return;
    const entry = libraryBooks.find((b) => b.bookId === bookId);
    if (!entry) return;
    dispatch(
      bookMetaActions.hydrateFromBookState({
        bookId,
        state: { title: entry.title, author: entry.author, series: entry.series },
      }),
    );
    /* #3784 P12-2 — the editor is up on these details before the first full
       read lands, so typing can start here. Record the entry's manuscript, so
       that read can still tell a re-import under the same id. */
    if (!metaReadFor.current.has(bookId) && entry.manuscriptId) {
      metaReadFor.current.set(bookId, entry.manuscriptId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, stageKind, libraryBooks, bookMetaSavedKeys]);

  /* Voice matching — fires once per (stage=confirm, bookId) once the cast
     roster has actually been hydrated. The `characters.length > 0` guard +
     the `voiceMatchFiredFor` ref together solve a race: on a fresh book
     open, the hydrate effect above is still in flight when this effect
     first runs, so `characters` is []. Without the guard we'd fire
     voice-match with an empty roster, the response would carry no
     candidates, and the stale `matchedFrom` already on disk would survive
     unchallenged — keeping older books' cached matches from picking up
     the new `bookId` / `characterId` fields the override flow depends
     on. The ref guard then stops re-firing on every subsequent cast
     mutation (Phase 0a snapshots, applyVoiceMatches itself, profile
     edits). A match cancelled by its own cleanup before it answered (a
     character added or removed mid-match) re-arms the guard, so the re-run
     matches the current roster. The `holdsStageBook` check closes the same race one level
     up: until the per-book read lands, the slices can still hold ANOTHER
     book's cast (a skipped analysis result, a library open after viewing
     book B), and applyVoiceMatches is a persisted action — it would PUT
     that cast to this book's cast.json. Returning before the ref is set
     leaves the once-guard unspent, so the real match runs once the slices
     hold this book. */
  const voiceMatchFiredFor = useRef<string | null>(null);
  /* The effect's roster dependency: the sorted ids, so a swap to different ids
     at the same count re-runs it too (a bare length misses that), while an
     identity-only change does not. */
  const rosterKey = useMemo(() => characters.map((c) => c.id).sort().join('\n'), [characters]);
  /* Plan 291 (#4031), item 13 — the match's result is a persisted cast save, so
     it waits until the book's cast is editable. Skipped before the once-guard
     arms, it runs once after the gate's re-hydrate releases the cast. */
  const castReadOnly = useAppSelector((s) => (bookId ? selectCastReadOnly(s, bookId) : false));
  const holdsStageBook = useAppSelector((s) => bookId != null && selectHoldsBook(s, bookId));
  useEffect(() => {
    if (stageKind !== 'confirm') {
      /* Clear the once-guard when leaving the confirm stage so a
         subsequent re-analyse (books → analysing → confirm) gets a
         fresh voice-match run for the same bookId. Without this, the
         user could re-parse + re-analyse a book and never see updated
         matches. */
      voiceMatchFiredFor.current = null;
      return;
    }
    if (!bookId) return;
    if (characters.length === 0) return;
    if (!holdsStageBook) return;
    if (castReadOnly) return;
    if (voiceMatchFiredFor.current === bookId) return;
    voiceMatchFiredFor.current = bookId;
    let cancelled = false;
    let settled = false;
    api.matchVoices({ bookId, characters }).then(
      (res) => {
        settled = true;
        if (!cancelled) dispatch(castActions.applyVoiceMatches(res));
      },
      (err) => {
        settled = true;
        throw err;
      },
    );
    return () => {
      cancelled = true;
      /* #3840 — a match this cleanup cancels never applied, so give the visit
         its match back: re-arm the once-guard and the re-run matches the
         current roster. A match that already answered stays spent. */
      if (!settled && voiceMatchFiredFor.current === bookId) voiceMatchFiredFor.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageKind, bookId, rosterKey, holdsStageBook, castReadOnly]);

  /* Revisions + drift poll — active book on a 30 s tick (existing behavior).
     Plan 83 layered a 120 s background fan-out across non-active books past
     the cast-pending stage so foreign-book drift surfaces in the active
     book's Drift Report modal without a navigate. The two tickers run in
     separate useEffects so changing the active book doesn't restart the
     background timer. */
  useEffect(() => {
    if (stageKind !== 'ready' || !bookId) return;
    let cancelled = false;
    const fetchOnce = () =>
      api
        .pollRevisions({ bookId })
        .then((res) => {
          if (
            !cancelled &&
            (store.getState().ui.stage as { bookId?: string }).bookId === bookId
          ) {
            dispatch(revisionsActions.applyPoll({ ...res, bookId }));
          }
        })
        .catch((err) => console.warn('[revisions] active poll failed:', (err as Error).message));
    fetchOnce();
    const t = setInterval(fetchOnce, 30000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageKind, bookId, dispatch]);

  /* Plan 83 — background fan-out across non-active books past cast-pending
     (i.e. books that have actual chapter audio to drift). Excludes the
     active book (covered by the 30 s ticker above). Cadence is 120 s to
     conserve free-tier server quotas; the slice's applyBackgroundPoll
     action merges drift per bookId and never writes pending — unlike the
     active-book applyPoll above, which adopts the server's `pending` for the
     active book (#3376). */
  const bgBookIds = useMemo(() => {
    return library.books
      .filter(
        (b) =>
          b.status !== 'not_analysed' &&
          b.status !== 'analysing' &&
          b.status !== 'cast_pending' &&
          b.status !== 'voices_pending' &&
          b.status !== 'unreadable' &&
          b.status !== 'orphaned' &&
          b.bookId !== bookId,
      )
      .map((b) => b.bookId);
  }, [library.books, bookId]);
  const bgKey = bgBookIds.join('|');
  useEffect(() => {
    if (bgBookIds.length === 0) return;
    let cancelled = false;
    const fetchOnce = () => {
      for (let i = 0; i < bgBookIds.length; i += BULK_POLL_MAX) {
        const chunk = bgBookIds.slice(i, i + BULK_POLL_MAX);
        api
          .pollRevisionsBulk({ bookIds: chunk })
          .then((res) => {
            if (cancelled) return;
            for (const [id, r] of Object.entries(res.byBookId)) {
              dispatch(revisionsActions.applyBackgroundPoll({ bookId: id, drift: r.drift }));
            }
            for (const [id, msg] of Object.entries(res.errors ?? {})) {
              warnOnce(`book:${id}`, `[revisions] background poll skipped ${id}: ${msg}`);
            }
          })
          .catch((err) =>
            warnOnce(
              `chunk:${(err as Error).message}`,
              `[revisions] background poll failed: ${(err as Error).message}`,
            ),
          );
      }
    };
    fetchOnce();
    const t = setInterval(fetchOnce, 120000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bgKey, dispatch]);

  /* Task 13 (fs-65 Phase 3) — eager prosody auto-trigger keyed on library
     status. Fires the two-pass prosody annotation (emotions + instruct) for
     every book that transitions to analysis-complete in library.books —
     for both the active book AND background books (round-2 Critical: ui.stage
     is singular and cannot observe background-analysed books).

     Design constraints honoured here:
     - Keyed on library.books status, NOT stageKind (fires for all books).
     - Seed-on-mount: existing complete books are added to `considered` on the
       first run WITHOUT firing (skips the pre-existing library; makes a Layout
       remount self-healing — round-2 #5).
     - Authoritative disk gate: reads prosodyEnabled + prosodyAnnotated from
       getBookState, never from the store selector (opt-out hydration race,
       round-2 #2).
     - Detached job: void (async () => {...})() NOT tied to effect cleanup
       (survives a book-switch, round-1 H2).
     - Partial-aware watermark: writes prosodyAnnotated:true only when
       failed === 0 and nothing was skipped.
     - Retry-safe: a run that never started (its book-state read threw)
       removes the book from considered (round-1 H3). A run that started
       does not — see the next point.
     - Re-run on open (#3435): a run writes prosodyAnnotated:false for its
       own book as it STARTS (a reload or app close mid-run leaves it
       marked), and true only at a clean end. So a run that did not finish —
       skipped work (see below), a failed chapter, a throw, a reload, or a
       background run that yielded — leaves the book marked unfinished, and
       a book so marked is run again, fill-only, when it is next opened — the
       open trigger after this effect — and only then: a started run stays in
       `considered`, so this trigger never restarts it (the open trigger's
       run yields to the user's work and holds audio; this one does not). A
       book whose watermark is unset (the seed passed over it) is not run:
       pre-existing books are not retro-annotated (fs-65). */
  const isAnalysisComplete = (s: string) =>
    s !== 'not_analysed' && s !== 'analysing' && s !== 'unreadable' && s !== 'orphaned';

  const prosodyConsidered = useRef<Set<string>>(new Set());
  const prosodySeeded = useRef(false);
  /* #3435 — books with a run started here still in flight. Set before the
     first await, so the library trigger and the open trigger never start a
     second, concurrent run for one book. */
  const prosodyInFlight = useRef<Set<string>>(new Set());
  /* #3967 — the live book-state reads of detached runs; Layout unmounting
     aborts them (a book-switch does not). */
  const prosodyReads = useRef<Set<AbortController>>(new Set());
  useEffect(
    () => () => {
      for (const c of prosodyReads.current) c.abort();
    },
    [],
  );
  /* #3435 — the open book the open trigger has already run during this visit
     (or left to a run already in flight), the book it left to an in-flight
     run, and a tick that re-arms it. */
  const prosodyOpenHandled = useRef<string | null>(null);
  const prosodyOpenDeferred = useRef<string | null>(null);
  const [prosodyRerunTick, setProsodyRerunTick] = useState(0);
  /* #3435 (PR #3505 CI) — the open trigger's run is BACKGROUND work: its pill
     shows, but it never makes the book busy (analysis-substage-selectors), so
     Generate / Resume / Design / Detect and the queue stay open while it runs.
     It yields instead: the moment the user starts work of their own on the
     book (selectBookHasForegroundWork, which counts an analysis run) or the
     book turns read-only (selectCastReadOnly, #4098: an analysis run or its era;
     the persistence gate would drop every annotation), or the book stops being the open trigger's book (another book or a non-book
     view opens), it is aborted and its pill cleared; the book stays marked
     unfinished, so it is run again the next time it is opened. So at most
     one background run at a time: the open book's. The run in flight, if
     any. */
  const prosodyBackground = useRef<{ id: string; ctrl: AbortController } | null>(null);
  /* #3400 — a library-triggered run is not background work (its pill blocks the
     book like a manual run's), so the foreground-work yield above does not
     apply to it; a chapter restructure still ends it, because the restructure
     re-keys the sentences it snapshotted. It stays marked unfinished, and the
     open trigger runs it again. */
  const prosodyLibraryRuns = useRef<Map<string, AbortController>>(new Map());
  useEffect(
    () =>
      store.subscribe(() => {
        for (const [restructuring, libraryRun] of prosodyLibraryRuns.current) {
          if (libraryRun.signal.aborted || !selectBookRestructuring(store.getState(), restructuring)) continue;
          libraryRun.abort();
          // Its pill blocks the book; drop it now, not when the passes return.
          if (store.getState().prosody.activeStreams[restructuring])
            dispatch(prosodyActions.clear({ bookId: restructuring }));
        }
        const bg = prosodyBackground.current;
        if (!bg || bg.ctrl.signal.aborted) return;
        const s = store.getState();
        if (selectOpenProsodyBookId(s) === bg.id && !prosodyBookBlocked(s, bg.id)) return;
        bg.ctrl.abort();
        if (s.prosody.activeStreams[bg.id]?.background) dispatch(prosodyActions.clear({ bookId: bg.id }));
      }),
    [store, dispatch],
  );
  const runAutoProsody = (id: string, { background = false }: { background?: boolean } = {}) => {
    if (prosodyInFlight.current.has(id)) return; // already running here
    if (!shouldAutoTriggerProsody(store.getState(), id)) return; // already running here / cross-tab
    prosodyInFlight.current.add(id);
    void (async () => {
      /* Detached: not tied to effect cleanup — survives a book-switch. Its
         book-state read is bounded (BOOK_READ_TIMEOUT_MS), an expired read is
         retried until it lands, and it is aborted when Layout unmounts, never
         on a book-switch (#3967). */
      let pillActive = false;
      let skippedWork = false;
      let ctrl: AbortController | null = null;
      let unsubscribeAnalysis: (() => void) | undefined;
      const readCtrl = new AbortController();
      const timers = new Set<ReturnType<typeof setTimeout>>();
      prosodyReads.current.add(readCtrl);
      try {
        const st = await readWithRetry((signal) => api.getBookState(id, signal), readCtrl.signal, timers);
        if (!st || st.state.prosodyEnabled === false) return; // authoritative opt-out
        if (st.state.prosodyAnnotated) return;               // watermark → no-op
        /* The open trigger re-runs only a book marked unfinished — never one
           whose watermark is unset (fs-65: no retro-annotation on upgrade). */
        if (background && st.state.prosodyAnnotated !== false) return;
        /* #3400 — a library run does not start while the book's chapters are
           being restructured: the start mark below is a state.json write that
           would race the restructure's own. The book is marked unfinished once
           the restructure ends instead (held, never dropped), so the open
           trigger runs it the next time the book is open. */
        if (!background && selectBookRestructuring(store.getState(), id)) {
          markProsodyUnfinished(store, id);
          return;
        }
        const book = { bookId: id, manuscriptId: st.state.manuscriptId };
        const isOpen = () => {
          const s = store.getState();
          return selectIsOpenBook(s, book) && stageNamesBook(s.ui.stage, book) === true;
        };
        if (background) {
          /* Never start a run that could apply nothing (the slices hold the
             book under another manuscriptId than its read reports, or it is no
             longer open), nor one the user's own work, or a read-only book
             (#4098), would end at once — the open trigger looks again when
             that is gone. */
          if (!isOpen() || selectOpenProsodyBookId(store.getState()) !== id) return;
          if (prosodyBookBlocked(store.getState(), id)) {
            if (prosodyOpenHandled.current === id) prosodyOpenHandled.current = null;
            return;
          }
          ctrl = new AbortController();
          prosodyBackground.current = { id, ctrl };
        } else {
          ctrl = new AbortController();
          prosodyLibraryRuns.current.set(id, ctrl);
        }
        dispatch(
          prosodyActions.setActive({
            bookId: id,
            progress: 0,
            label: 'Detecting emotions',
            ...(background ? { background: true } : {}),
          }),
        );
        pillActive = true;
        /* #3435 — marks THIS run's book (by id, never the book the slices or the
           stage hold) unfinished as the run STARTS, before its first pass: a
           run cut off by a reload or app close then leaves the mark, and the
           open trigger re-runs the book on its next open. Only a clean end
           below replaces it with true. */
        await api
          .putBookState(id, { slice: 'state', patch: { prosodyAnnotated: false } })
          .catch(() => {});
        /* #3435 — the run outlives the book on screen, and the server never
           writes these annotations: they land in the manuscript slice, which
           holds ONE book and is saved into the book the stage names. Apply
           them only while the slices hold this book (store/open-book.ts) AND
           the stage names it — the stage moves before the next book's read
           lands, and a write in that window would be saved into the next
           book. A skipped annotation leaves the start mark in place (the
           book never reaches true), like a partial failure, and the open
           trigger below runs it again (fill-only) the next time the book is
           open — at once, if it is open again by the time this run ends. A
           background run that yielded applies nothing more and leaves the
           start mark too. */
        const signal = ctrl?.signal;
        /* A re-run never rewrites the text of a chapter with rendered audio
           (done, rendering, a render stamp, or a render map on disk — a chapter
           that failed before it ever rendered has none) — that would leave its
           audio stale. The book this run targets is the one the chapters slice
           holds whenever an annotation may apply at all (isOpen). */
        const holdsAudio = background
          ? (chapterId: number) => chapterHoldsAudio(store.getState().chapters, chapterId)
          : undefined;
        /* #7130 -- an analysis that BEGINS during the run replaces the lines it was made for: it
           applies nothing more, even once that analysis is over. One that was already ending as
           the run started (its era outlives it until the re-read) does not count. */
        let analysed = false;
        let readOnly = selectCastReadOnly(store.getState(), id);
        unsubscribeAnalysis = store.subscribe(() => {
          const now = selectCastReadOnly(store.getState(), id);
          if (now && !readOnly) analysed = true;
          readOnly = now;
        });
        const { failed, skipped } = await runProsodyPasses(id, {
          dispatch,
          ...(signal ? { signal } : {}),
          ...(holdsAudio ? { holdsAudio } : {}),
          onProgress: (f, d) => {
            if (!signal?.aborted)
              dispatch(prosodyActions.updateProgress(buildProsodyProgressPayload(id, f, d)));
          },
          canApply: () =>
            !signal?.aborted && !analysed && isOpen() && !selectCastReadOnly(store.getState(), id),
        });
        /* Yielded, partial or skipped: the start mark stays, and the open
           trigger owns the fill-only re-run — the book stays in `considered`. */
        if (!signal?.aborted) {
          if (failed === 0 && skipped === 0)
            await api.putBookState(id, { slice: 'state', patch: { prosodyAnnotated: true } });
          else skippedWork = skipped > 0;
        }
      } catch {
        /* A run that never started (its read threw) retries on the next
           transition; one that started keeps its mark for the open trigger. */
        if (!pillActive) prosodyConsidered.current.delete(id);
      } finally {
        unsubscribeAnalysis?.();
        timers.forEach(clearTimeout);
        timers.clear();
        prosodyReads.current.delete(readCtrl);
        if (ctrl && !background) {
          if (prosodyLibraryRuns.current.get(id) === ctrl) prosodyLibraryRuns.current.delete(id);
          if (pillActive) dispatch(prosodyActions.clear({ bookId: id }));
        } else if (ctrl) {
          // Only its own pill: a manual run may have taken the book's entry.
          if (prosodyBackground.current?.ctrl === ctrl) prosodyBackground.current = null;
          if (pillActive && store.getState().prosody.activeStreams[id]?.background)
            dispatch(prosodyActions.clear({ bookId: id }));
        } else if (pillActive) dispatch(prosodyActions.clear({ bookId: id }));
        prosodyInFlight.current.delete(id);
        /* The open trigger left this visit to this run: re-arm it so the
           skipped work is filled now, while the book is open. Only then — a
           run the open trigger started itself that still skipped work (the
           slices hold the book under another manuscriptId than its read
           reports) would skip again, so re-arming it would loop. */
        if (prosodyOpenDeferred.current === id) {
          prosodyOpenDeferred.current = null;
          if (skippedWork && prosodyOpenHandled.current === id) {
            prosodyOpenHandled.current = null;
            setProsodyRerunTick((n) => n + 1);
          }
        }
      }
    })();
  };
  const completeIds = useMemo(
    () => library.books.filter((b) => isAnalysisComplete(b.status)).map((b) => b.bookId),
    [library.books],
  );
  const completeKey = completeIds.join('|');
  useEffect(() => {
    /* Wait for the library to actually hydrate before seeding. `library.books`
       is [] until getLibrary() resolves (a separate, async effect). Seeding on
       the first effect run — while the library is still empty — captured an
       EMPTY baseline, so when the real library landed every pre-existing
       complete book looked brand-new and the trigger fired runProsodyPasses for
       the whole backlog at once (boot seed-race: floods SSE connections + the
       GPU queue + VRAM, the app-wide hang on restart). Gating the seed on
       `loaded` makes the FIRST loaded snapshot the baseline, so only genuine
       post-load transitions fire. */
    if (!library.loaded) return;
    if (!prosodySeeded.current) {
      // First loaded snapshot: mark all currently-complete books as already
      // considered (no backlog auto-spend; makes a remount self-healing).
      completeIds.forEach((id) => prosodyConsidered.current.add(id));
      prosodySeeded.current = true;
      return;
    }
    for (const id of completeIds) {
      if (prosodyConsidered.current.has(id)) continue; // already handled this session
      prosodyConsidered.current.add(id);
      runAutoProsody(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completeKey, library.loaded]);

  /* #3435 (PR #3505 review passes 6-7) — re-run on open. The trigger above
     keys on library.books, which refreshes on the Library: a book analysed in
     the foreground is usually first seen complete there, where its
     annotations cannot land, and that run leaves it marked unfinished. So when an
     analysis-complete book is open (the stage names it and the slices hold
     it) and its watermark is explicitly false, run it again: once per visit,
     fill-only (applyDetectedEmotions / applyDetectedInstruct never overwrite
     a filled emotion or instruct, and a chapter with rendered audio keeps its
     text), never alongside a run already in flight for it, and gated by the
     same getBookState read. An unset watermark is left alone (fs-65). */
  const openProsodyBookId = useAppSelector(selectOpenProsodyBookId);
  const openProsodyBusy = useAppSelector((s) =>
    openProsodyBookId
      ? !shouldAutoTriggerProsody(s, openProsodyBookId) ||
        prosodyBookBlocked(s, openProsodyBookId)
      : false,
  );
  useEffect(() => {
    const id = openProsodyBookId;
    if (!id) {
      prosodyOpenHandled.current = null;
      prosodyOpenDeferred.current = null;
      return;
    }
    if (prosodyOpenHandled.current === id) return;
    if (!completeIds.includes(id)) return;
    if (prosodyInFlight.current.has(id)) {
      prosodyOpenHandled.current = id; // that run covers this visit (re-arms if it skipped work)
      prosodyOpenDeferred.current = id;
      return;
    }
    if (openProsodyBusy) return; // the user's own work on the book, or a read-only book (#4098) — looked at again when it ends
    prosodyOpenHandled.current = id;
    runAutoProsody(id, { background: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openProsodyBookId, completeKey, openProsodyBusy, prosodyRerunTick]);

  /* Top-bar TTS pill — shown whenever a book is in scope (Confirm Cast,
     Analysing, Ready). Books/upload don't render it since TTS only matters
     once a manuscript is loaded. Single /health poll owned here; the
     Generation view's local pill reads the same state via LayoutContext
     (plan 30 G1 consolidation). */
  const ttsLifecycle = useTtsLifecycle();
  /* #3084 N5 — the one /health poll also tells the GPU guards where an `auto` TTS engine
     actually runs (a resident Qwen's card, or CPU). Keyed on the serialised value, so a poll
     that reports the same devices dispatches nothing. */
  const reportedTtsDevices = reportedTtsDevicesFrom(ttsLifecycle.sidecarHealth ?? null);
  const reportedTtsDevicesKey = JSON.stringify(reportedTtsDevices);
  useEffect(() => {
    dispatch(configSlice.actions.ttsDevicesReported(reportedTtsDevices));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportedTtsDevicesKey]);
  /* Plan 41 — single mount of the theme hook. Writes the resolved
     theme to <html data-theme> on every change (override, account
     hydrate, OS scheme flip). Return value unused at this layer —
     the paint surface is CSS, not React. */
  useTheme();
  /* fe-2 — apply device-local accessibility settings (high-contrast +
     text-scale) to <html>, same single-mount shape as useTheme. */
  useAccessibilitySettings();
  const priorRoster = bookId ? (priorRosterByBook.get(bookId) ?? []) : [];
  const ctx: LayoutContext = {
    showInfo,
    showError,
    pushToast,
    ttsLifecycle,
    priorRoster,
    openFixCharacterAudio,
    bookInUse: inUseBook?.bookId === bookId,
  };

  /* Reverse local-analyzer guard for the regenerate modals (D2 in
     plan 32). The modals' onConfirm callbacks all dispatch a
     chaptersActions.regenerate* action that the
     generation-stream-middleware reconciles into a fresh openHandle —
     i.e. an explicit user-driven start of TTS work. When a local
     analysis is alive, gate that start behind the prompt; otherwise
     pass through. The Resume / Pause toggle in generation.tsx has its
     own instance of this hook so the Generate view's button is
     gated symmetrically. */
  const {
    guard: reverseAnalyzerGuard,
    dismiss: dismissReverseAnalyzerGuard,
    modal: reverseAnalyzerGuardModal,
  } = useReverseLocalAnalyzerGuard();

  /* #3519 — a book-scoped surface left open when the stage moves to another
     book is closed there. Its ids (character, chapter, revision) are the old
     book's: the edit gate only hides it while the slices catch up, so without
     this it would show again over the new book once they do. The first run is
     the mount, which closes nothing: a reload keeps the stage's own open
     surfaces (the profile drawer's id rides the URL). */
  const lastStageBookId = useRef(bookId);
  useEffect(() => {
    if (lastStageBookId.current === bookId) return;
    lastStageBookId.current = bookId;
    dispatch(uiActions.setMatchDetailFor(null));
    dispatch(uiActions.closeStartGenPrompt());
    dispatch(uiActions.setRegenChapter(null));
    dispatch(uiActions.setRegenCharacterCtx(null));
    dispatch(uiActions.setShowDriftReport(false));
    dispatch(uiActions.setOpenRevision(null));
    setDuplicateReviewOpen(false);
    setReassignSource(null);
    setFixAudioFor(null);
    setFixAudioPreScoped(null);
    dismissReverseAnalyzerGuard();
  }, [bookId, dispatch, dismissReverseAnalyzerGuard]);
  /* Task 9 (#2246) — the global language-guard host. The four 409 sites in
     src/lib/api.ts route a language-unset failure here (via the shared bus)
     instead of surfacing a generic error toast; this hook owns the one modal
     instance for the whole layout. */
  const { modal: languageGuardModal } = useLanguageGuard();
  const showGlobalTtsPill =
    stageKind === 'analysing' || stageKind === 'confirm' || stageKind === 'ready';
  /* Pills only render for engines actually in use by the current book —
     Coqui / Kokoro pills when the book synthesises with them, the Qwen
     pill when any cast member is pinned to the bespoke Qwen engine
     (plan 108). Derived from the book's effective default model key PLUS
     per-character `ttsEngine` overrides (see selectEnginesInUse).
     Gemini has no Stop pill (cloud, no VRAM to free). */
  const enginesInUse = useAppSelector(selectEnginesInUse);
  /* The user-wide default/primary engine. Its Load/Stop pill stays reachable
     on every view (incl. book-less ones like Books home) so the model can be
     pre-loaded right after launch — whereas the per-character additions in
     `enginesInUse` (e.g. a Qwen-pinned cast member) only surface once a book
     is open. Gemini has no pill (cloud, no VRAM to free), so a Gemini default
     contributes nothing here and the popover keeps its fallback text. */
  const defaultEngine = useAppSelector(selectDefaultTtsEngine);
  const enginesToShow = (() => {
    const set = new Set<EngineFamily>();
    if (defaultEngine && defaultEngine !== 'gemini') set.add(defaultEngine);
    if (showGlobalTtsPill) for (const e of enginesInUse) set.add(e);
    /* ALSO surface any model that is actually RESIDENT in the sidecar, even if
       the current book's cast doesn't use it. A model can load without being in
       `enginesInUse` — most notably Kokoro pre-warmed as the Qwen→Kokoro
       fallback target. Without this, that model holds VRAM invisibly (no pill,
       no Stop control) — the 2026-05-30 "why is Kokoro loaded and I can't kill
       it" report. `ready`/`streaming`/`loading` all mean it's holding (or about
       to hold) VRAM, so it gets a kill pill. */
    for (const e of ['kokoro', 'coqui', 'qwen'] as const) {
      const st = ttsLifecycle[e].state;
      if (st === 'ready' || st === 'streaming' || st === 'loading') set.add(e);
    }
    /* Qwen 1.7B-Base (fs-55): show alongside the Qwen pill when resident.
       qwen1_7b is not an EngineFamily so we track it separately via the
       ttsLifecycle — the pill renders when qwen_base17_loaded or loading. */
    return set;
  })();
  const showTtsControls = enginesToShow.size > 0;
  /* GPU semaphore badge — prefixes the TTS pill cluster with
     "GPU busy · N waiting ·" when this session is waiting behind another
     session's sidecar call for GPU capacity. Worded to NOT collide with the
     generation queue (the queue chip / queue modal) — this is GPU
     resource contention, a different thing. Hidden when depth is 0 or
     undefined (older server that doesn't expose /api/gpu/queue). The
     depth comes from the sidecar client's no-capacity poll-wait counter
     (server/src/tts/sidecar.ts getCapacityWaiterCount()) — capacity
     admission is the sidecar's own job now (vram-aware placement). */
  const gpuQueueDepth = ttsLifecycle.gpuQueueDepth;
  const showGpuQueueBadge = typeof gpuQueueDepth === 'number' && gpuQueueDepth > 0;
  /* Only suppress the pill's own Retry when the sidecar diagnosis has a
     specific, actionable cause about to render as a Status-popover
     DiagnosisBlock — a merely-transient booting state has no diagnosis
     action either, so the pill's Retry stays the only affordance there,
     matching today's behavior. */
  const suppressUnreachableSidecarAction =
    setupReadiness?.blockers.sidecar.status === 'fail' &&
    setupReadiness.blockers.sidecar.cause !== 'unreachable-transient';
  const ttsPillElement = showTtsControls ? (
    <span className="inline-flex items-center gap-2 flex-wrap">
      {showGpuQueueBadge && (
        <span
          className="text-xs text-ink/70 tabular-nums"
          aria-label={`GPU busy: ${gpuQueueDepth} waiting`}
        >
          GPU busy · {gpuQueueDepth} waiting ·
        </span>
      )}
      {enginesToShow.has('kokoro') && (
        <ModelControlPill
          kind="tts"
          engineLabel="Kokoro"
          state={ttsLifecycle.kokoro.state}
          unreachableLabel="Voice engine not running"
          suppressUnreachableAction={suppressUnreachableSidecarAction}
          onLoad={() => {
            void ttsLifecycle.kokoro.onLoad();
          }}
          onStop={() => {
            void ttsLifecycle.kokoro.onStop();
          }}
        />
      )}
      {enginesToShow.has('coqui') && (
        <ModelControlPill
          kind="tts"
          engineLabel="Coqui XTTS"
          state={ttsLifecycle.coqui.state}
          unreachableLabel="Voice engine not running"
          suppressUnreachableAction={suppressUnreachableSidecarAction}
          onLoad={() => {
            void ttsLifecycle.coqui.onLoad();
          }}
          onStop={() => {
            void ttsLifecycle.coqui.onStop();
          }}
        />
      )}
      {enginesToShow.has('qwen') && (
        <ModelControlPill
          kind="tts"
          engineLabel="Qwen"
          state={ttsLifecycle.qwen.state}
          unreachableLabel="Voice engine not running"
          suppressUnreachableAction={suppressUnreachableSidecarAction}
          onLoad={() => {
            void ttsLifecycle.qwen.onLoad();
          }}
          onStop={() => {
            void ttsLifecycle.qwen.onStop();
          }}
        />
      )}
      {(enginesToShow.has('qwen') ||
        ttsLifecycle.qwen1_7b.state === 'ready' ||
        ttsLifecycle.qwen1_7b.state === 'loading') && (
        <ModelControlPill
          kind="tts"
          engineLabel="Qwen 1.7B"
          state={ttsLifecycle.qwen1_7b.state}
          unreachableLabel="Voice engine not running"
          suppressUnreachableAction={suppressUnreachableSidecarAction}
          onLoad={() => {
            void ttsLifecycle.qwen1_7b.onLoad();
          }}
          onStop={() => {
            void ttsLifecycle.qwen1_7b.onStop();
          }}
        />
      )}
      {/* Whisper ASR content-QA (srv-31) — display-only, shown only when the
          server has ASR enabled (SEG_ASR_ENABLED). No Load/Stop: it loads
          lazily on /transcribe and idle-evicts. */}
      {ttsLifecycle.asr.enabled && (
        <AsrStatusBadge
          state={ttsLifecycle.asr.state}
          device={ttsLifecycle.asr.device}
          loadFailed={ttsLifecycle.asr.loadFailedModel != null}
        />
      )}
    </span>
  ) : null;

  /* Re-render once per second while a generation run is alive so the global
     pill's "stalled" computation has a clock to react against. The middleware
     keeps the SSE open across all navigation; this is purely a UI tick to
     surface elapsed-since-last-tick. */
  const [, forceClockTick] = useState(0);
  const pillAlive = activeStreams.length > 0;
  useEffect(() => {
    if (!pillAlive) return;
    const id = setInterval(() => forceClockTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [pillAlive]);

  /* fs-54 — client-side stall tracking for export jobs. Unlike the
     generation/analysis/design streams (which stamp lastTickAt on every
     server tick), BookExportJob carries none — adding one would be a wire
     change the design spec deliberately avoided. Instead, track per-job-id
     the last time `progress` actually changed; a job whose progress hasn't
     moved in STALL_THRESHOLD_MS is stalled. Lives in a ref (not state) so
     updating it never itself triggers a re-render — the per-second
     forceClockTick above already re-renders Layout, which is when the ref
     is read (in the exportPill IIFE below). */
  const exportProgressRef = useRef<Record<string, { progress: number | null; changedAt: number }>>(
    {},
  );
  useEffect(() => {
    const now = Date.now();
    const seen = new Set<string>();
    for (const jobs of Object.values(exportsByBookId)) {
      for (const job of jobs) {
        if (job.status !== 'queued' && job.status !== 'in_progress') continue;
        seen.add(job.id);
        const prev = exportProgressRef.current[job.id];
        if (!prev || prev.progress !== (job.progress ?? null)) {
          exportProgressRef.current[job.id] = { progress: job.progress ?? null, changedAt: now };
        }
      }
    }
    for (const id of Object.keys(exportProgressRef.current)) {
      if (!seen.has(id)) delete exportProgressRef.current[id];
    }
  }, [exportsByBookId]);

  /* Pill is anchored to the middleware's cross-book snapshot, NOT the live
     chapters slice. The snapshot keeps moving while the user is on the
     generating book; it freezes (but keeps rendering) once they navigate
     into a different book, so the pill remains a clickable shortcut back
     to /books/{generatingBookId}/generate from anywhere in the app.
     Computed inline (not memoised) so the per-second forceClockTick above
     keeps the "stalled" check fresh against Date.now(). */
  const generationPill: GenerationPillData | null = (() => {
    if (activeStreams.length === 0) return null;
    /* Aggregate across every open stream, deduped per book (Wave 3 may have
       several books generating at once). Each snapshot is book-wide, so two
       concurrent chapters of the SAME book would otherwise double-count
       (`5/7` + `5/7` → `10/14`); aggregateStreamsByBook collapses per book
       first, then sums across distinct books. With one stream this is
       byte-identical to the prior single-snapshot pill. */
    const { done, total, inProgress } = aggregateStreamsByBook(activeStreams);
    const halted = activeStreams.some((s) => s.halted);
    const percent = total > 0 ? Math.round((done / total) * 100) : 0;
    /* Stalled only when EVERY in-flight stream is quiet — one moving stream
       means the run is alive. */
    const stalled =
      !halted &&
      inProgress > 0 &&
      activeStreams.every(
        (s) => s.lastTickAt != null && Date.now() - s.lastTickAt > STALL_THRESHOLD_MS,
      );
    const state: GenerationPillData['state'] = halted ? 'halted' : stalled ? 'stalled' : 'running';
    return {
      state,
      done,
      total,
      percent,
      /* One book → jump to its Generate view; several → open the queue modal
         (no single book to navigate to). */
      onClick:
        activeStreams.length === 1
          ? () => navigate(`/books/${activeStreams[0].bookId}/generate`)
          : () => dispatch(uiActions.openQueueModal()),
    };
  })();

  /* Sibling pill for in-flight analysis (B3). Same shape as the
     generation pill: anchored to the cross-book snapshot in
     `analysis.activeStream`, recomputed inline so the per-second
     forceClockTick refreshes the stalled check. The pill survives
     navigation away from the analysing view; clicking routes back
     to the analysing route for the manuscript that's still in flight. */
  const analysisPill: AnalysisPillData | null = (() => {
    if (!analysisStream) return null;
    const {
      bookId: streamBookId,
      phaseId,
      phaseLabel,
      phaseProgress,
      lastTickAt,
      state: streamState,
      haltReason,
      haltCode,
      kind,
      subsetChapterIds,
      phaseElapsedMs,
      model,
    } = analysisStream;
    /* Single source of truth for work-weighted analysis progress —
       shared with the analysing view's "Overall" bar via
       `src/lib/analysis-progress.ts`. EXCEPT a single-chapter subset, where
       `done/total` (and the server's coarse phaseProgress) is frozen — there we
       use the SAME per-chapter mapper the Generate-view row uses
       (`lib/reanalyse-progress.ts`) so the pill and the row show identical %. */
    const isSingleSubset = kind === 'subset' && (subsetChapterIds?.length ?? 0) === 1;
    const overall = isSingleSubset
      ? computeReanalyseProgress({
          phaseId: (phaseId === 1 ? 1 : 0) as 0 | 1,
          serverProgress: phaseProgress,
          phaseElapsedMs: phaseElapsedMs ?? 0,
        })
      : computeOverallProgress(phaseId, phaseProgress);
    const percent = Math.round(overall * 100);
    const stalled =
      streamState === 'running' && lastTickAt > 0 && Date.now() - lastTickAt > STALL_THRESHOLD_MS;
    const pillState: AnalysisPillData['state'] =
      streamState === 'halted'
        ? isNotAFailureHaltCode(haltCode)
          ? 'needs-action'
          : 'halted'
        : streamState === 'paused'
          ? 'paused'
          : stalled
            ? 'stalled'
            : 'running';
    return {
      state: pillState,
      phaseLabel,
      percent,
      haltReason,
      /* Plan 32 D2: pass through the subset discriminator so the pill
         renders "Retrying N chapters" copy instead of the generic
         "Analysing · <phaseLabel>". The pill defaults to main when
         undefined. */
      kind,
      subsetChapterCount: kind === 'subset' ? (subsetChapterIds?.length ?? 0) : undefined,
      model,
      onClick: () => {
        if (streamBookId) {
          navigate(`/books/${streamBookId}/analysing`);
        }
      },
    };
  })();


  /* Third status pill — the in-flight "Design full cast" bulk job. Mirrors the
     analysis/generation pill IIFEs: anchored to the cross-book `castDesign`
     snapshot, recomputed inline so the per-second forceClockTick refreshes the
     stalled check, surviving navigation; clicking routes to the book's Cast
     view. The terminal 'done' summary lingers briefly (the middleware clears
     it) so the user sees "Designed N · M failed". */
  const designPill: DesignPillData | null = (() => {
    if (!designSnapshot) return null;
    const { bookId: dBookId, total, done, skipped, failures, currentName, state } = designSnapshot;
    const completed = done + skipped;
    const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
    const stalled =
      state === 'running' &&
      designSnapshot.lastTickAt > 0 &&
      Date.now() - designSnapshot.lastTickAt > STALL_THRESHOLD_MS;
    const pillState: DesignPillData['state'] =
      state === 'halted' ? 'halted' : state === 'done' ? 'done' : stalled ? 'stalled' : 'running';
    return {
      state: pillState,
      done,
      total,
      percent,
      skipped,
      failureCount: failures.length,
      currentName,
      phase: designSnapshot.kind === 'single' ? designSnapshot.phase : undefined,
      onClick: () => {
        if (dBookId) navigate(`/books/${dBookId}/cast`);
      },
    };
  })();

  /* fs-54 — cross-book Export status pill. Mirrors the analysis/generation/
     design pill IIFEs: computed inline (not memoised) so the per-second
     forceClockTick keeps it live, survives navigation, one click routes
     back to the relevant book's Listen view. Visibility is the union of
     (a) any non-terminal job anywhere, and (b) an active completion-linger
     entry — without (b) the pill would vanish the instant the last job
     goes terminal, before the "Export done"/"Export failed" summary can be
     seen. */
  const exportPill: ExportPillData | null = (() => {
    const nonTerminalJobs: Array<{ bookId: string; job: BookExportJob }> = [];
    for (const [bookId, jobs] of Object.entries(exportsByBookId)) {
      for (const job of jobs) {
        /* cancelling is non-terminal (the work is still stopping), so it keeps
           the pill up; only in_progress jobs feed the average and stall below. */
        if (
          job.status === 'queued' ||
          job.status === 'in_progress' ||
          job.status === 'cancelling'
        ) {
          nonTerminalJobs.push({ bookId, job });
        }
      }
    }
    const lingerEntries = Object.entries(exportsLinger);
    if (nonTerminalJobs.length === 0 && lingerEntries.length === 0) return null;

    if (nonTerminalJobs.length > 0) {
      const now = Date.now();
      const inProgress = nonTerminalJobs.filter(({ job }) => job.status === 'in_progress');
      const percent =
        inProgress.length > 0
          ? inProgress.reduce((sum, { job }) => sum + (job.progress ?? 0), 0) / inProgress.length
          : undefined;
      /* Stalled only when EVERY in-flight (in_progress) job is quiet — one
         moving job means the run is alive. A queued-only set is never
         "stalled" (it's just waiting its turn). */
      const stalled =
        inProgress.length > 0 &&
        inProgress.every(({ job }) => {
          const tracked = exportProgressRef.current[job.id];
          return tracked != null && now - tracked.changedAt > STALL_THRESHOLD_MS;
        });
      const targetBookId = nonTerminalJobs[0].bookId;
      return {
        state: stalled ? 'stalled' : 'running',
        runningCount: nonTerminalJobs.length,
        percent,
        onClick: () => navigate(`/books/${targetBookId}/listen`),
      };
    }

    /* No live jobs left — render the linger entry. Per-book, not per-job
       (matching how the other three pills aggregate); with several books
       lingering at once, the most recently-set one wins. */
    const [lingerBookId, lingerEntry] = lingerEntries[lingerEntries.length - 1];
    return {
      state: lingerEntry.state,
      onClick: () => navigate(`/books/${lingerBookId}/listen`),
    };
  })();

  /* Plan 120 — collapse the live state into the single dominant summary the
     compact Status pill renders. Computed inline (not memoised) so the
     per-second forceClockTick above keeps the "stalled" rung fresh against
     Date.now(), same as the pill IIFEs. `anyModelLoading` only counts engines
     whose pill is actually shown. */
  const anyModelLoading =
    (['kokoro', 'coqui', 'qwen'] as const).some(
      (e) => enginesToShow.has(e) && ttsLifecycle[e].state === 'loading',
    ) || ttsLifecycle.qwen1_7b.state === 'loading';
  /* Show the Status pill whenever a TTS model control is shown (so the default
     engine's Load/Stop is always reachable, even on book-less views) OR there's
     cross-book activity / pending revisions to surface. On a fully idle global
     view with no pill to show (e.g. a Gemini default), the pill stays hidden so
     the workspace doesn't show a dead pill. */
  const showStatus =
    showTtsControls ||
    analysisPill !== null ||
    generationPill !== null ||
    designPill !== null ||
    exportPill !== null ||
    analysisSubstage !== null ||
    revisionsCount > 0;
  const statusSummary = showStatus
    ? summarizeStatus({
        analysis: analysisPill,
        generation: generationPill,
        design: designPill,
        exportPill,
        pendingRevisionsCount: revisionsCount,
        anyModelLoading,
        analysisSubstage: analysisSubstage
          ? {
              kind: analysisSubstage.kind,
              percent: analysisSubstage.percent,
              activityState: analysisSubstage.activityState,
              fallbackActive: analysisSubstage.fallbackActive,
            }
          : null,
      })
    : null;
  /* The detail rendered in the Status pill's hover/tap popover (the same data
     the plan-120 modal received). The "go to" handlers reuse the pills'
     existing onClick routing (single-book → Generate, multi-book → queue); the
     popover closes itself afterwards, so no modal-close dispatch is needed. */
  const statusDetail: StatusDetail = {
    ttsControls: ttsPillElement,
    analysis: analysisPill,
    generation: generationPill,
    design: designPill,
    exportPill,
    pendingRevisionsCount: revisionsCount,
    /* OD15, amended by OD28 and the PR #3594 review — the active book's
       preview comes first, because it is the take the user was just reviewing
       and closing it must not bury it behind older takes (the server appends,
       so pending[0] is the OLDEST). That is the preview's own recorded entry
       when it has one, else its stub; otherwise this is pending[0]. */
    onOpenRevisions: () => {
      const recorded = pending.find((p) => isPreviewEntry(previewRegen, bookId, p));
      if (recorded) {
        dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: recorded.id, chapterId: recorded.chapterId }));
        return;
      }
      if (previewStub) {
        dispatch(uiActions.setOpenRevision({ kind: 'preview-stub' }));
        return;
      }
      const first = pending[0];
      if (first) dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: first.id, chapterId: first.chapterId }));
    },
    onGoToAnalysing: () => analysisPill?.onClick(),
    onGoToGeneration: () => generationPill?.onClick(),
    onGoToDesign: () => designPill?.onClick(),
    onGoToExport: () => exportPill?.onClick(),
    analysisSubstage: analysisSubstage
      ? {
          label: analysisSubstage.label,
          percent: analysisSubstage.percent,
          chapterIndex: analysisSubstage.chapterIndex,
          totalChapters: analysisSubstage.totalChapters,
          estRemainingMs: analysisSubstage.estRemainingMs,
          model: analysisSubstage.model,
          engine: analysisSubstage.engine,
          activityState: analysisSubstage.activityState,
          activitySince: analysisSubstage.activitySince,
          fallbackActive: analysisSubstage.fallbackActive,
          fallbackReason: analysisSubstage.fallbackReason,
        }
      : null,
    readiness: setupReadiness,
    onDiagnosisRefetch: refetchSetupDiagnosis,
    analyzerCatalog,
  };

  /* fs-21 — boot-splash. Gates the first paint until the readiness probe
     resolves. Placed AFTER every hook call in the component so this early
     return can never skip a hook (rules-of-hooks). */
  if (setupReady === null) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas">
        <p className="text-ink/60 text-sm">Checking your setup…</p>
      </div>
    );
  }

  return (
    <div
      className={`min-h-screen ${
        trackChapter ? 'pb-[max(6rem,calc(var(--mini-player-h,0px)_+_1.75rem))]' : 'pb-20'
      }`}
    >
      <TopBar
        stage={stageKind}
        view={view}
        setView={(v) => dispatch(uiActions.changeView(v))}
        projectTitle={projectTitle}
        onHome={() => dispatch(uiActions.goHome())}
        onTitleClick={stageKind === 'confirm' ? () => dispatch(uiActions.reanalyse()) : undefined}
        statusSummary={statusSummary}
        statusDetail={statusDetail}
        onOpenVoices={() => dispatch(uiActions.openVoices())}
        onOpenChangelog={() => dispatch(uiActions.openChangelog())}
        onOpenAccount={() => dispatch(uiActions.openAccount())}
        /* fs-18 — all-users Admin watch console. Always available; the
           dev-only worktree list lives inside the view. */
        onOpenAdmin={() => dispatch(uiActions.openAdmin())}
        userDisplayName={userDisplayName}
        queueCount={queueCount}
        onOpenQueue={() => dispatch(uiActions.openQueueModal())}
      />

      {/* fs-1 — post-upgrade "What's new" banner, top of every view. Self-gated
          on the server's showWhatsNew flag (no-op in mock mode). */}
      <WhatsNewBanner />
      {!editsGated && <BulkReassignUndoBanner />}
      <SettingsCorruptBanner />
      <DuplicateBookRepairBanner />
      <KokoroCpuBanner />
      {/* #3713 — shown only when the repaired-id reload would loop (lib/repair-epoch.ts). */}
      <RepairReloadBlocked />

      {/* fe-27 — "update available" notifier; self-gated, dark in mock mode. */}
      <UpdateNotifierBanner />

      {/* Global TTS Load/Stop notices. Rendered here (not just in the Generate
          view) so a Load failure or analyzer-eviction triggered from the
          top-bar pill is visible on every stage that shows the pill —
          previously these only surfaced in generation.tsx, so a top-bar Load
          error silently reverted the pill to idle. Gated on the same flag as
          the pill itself, so notices from a book-less Load also surface.
          Server-reported conditions (Coqui extras, the Whisper graphics card
          library, a Whisper model that cannot load, #2131, a voice engine that
          is down, #6426) mount it on their own. */}
      {(showTtsControls ||
        ttsLifecycle.sidecarHealth?.ttsDown ||
        ttsLifecycle.sidecarHealth?.coquiExtras ||
        ttsLifecycle.sidecarHealth?.whisperGpu ||
        ttsLifecycle.asr.loadFailureToShow) && (
        <TtsNoticeBanner
          ttsDown={ttsLifecycle.sidecarHealth?.ttsDown}
          ttsTripped={ttsLifecycle.sidecarHealth?.ttsTripped}
          ttsRamLimit={ttsLifecycle.sidecarHealth?.ttsRamLimit}
          evictionNotice={ttsLifecycle.evictionNotice}
          loadErrorNotice={ttsLifecycle.loadErrorNotice}
          tripNotice={ttsLifecycle.tripNotice}
          coquiExtras={ttsLifecycle.sidecarHealth?.coquiExtras ?? null}
          whisperGpu={ttsLifecycle.sidecarHealth?.whisperGpu ?? null}
          onWhisperInstallStarted={ttsLifecycle.refreshHealth}
          asrLoadFailedModel={ttsLifecycle.asr.loadFailureToShow ?? null}
          onDismissAsrLoadFailure={ttsLifecycle.asr.dismissLoadFailure}
          onDismiss={ttsLifecycle.dismissNotices}
          kokoro={ttsLifecycle.kokoro}
          coqui={ttsLifecycle.coqui}
        />
      )}

      {inUseBook && inUseBook.bookId === bookId && (
        <div
          role="alert"
          data-testid="book-in-use"
          className="mx-auto my-6 flex max-w-xl flex-col items-center gap-3 px-6 text-center text-sm text-ink/70"
        >
          <p>{inUseBook.message}</p>
          <button
            type="button"
            className="min-h-[44px] fine-pointer:min-h-0 font-semibold underline text-ink"
            onClick={() => setFullReadTick((t) => t + 1)}
          >
            Try again
          </button>
        </div>
      )}

      {/* #3519 — while the slices hold another book than the stage names, the
          view is inert under a loading overlay: the persistence gate would
          drop an edit made there (#3624). Both wrappers stay mounted so the
          view is not remounted when the gate clears. Global chrome sits
          outside, so the user can still leave. */}
      <div className={editsGated ? 'relative' : undefined}>
        <div
          inert={editsGated}
          aria-busy={editsGated || undefined}
          className={editsGated ? 'isolate' : undefined}
        >
          {/* Plan 89 C5 — single shared Suspense boundary for the route-leaf
              views (each lazy-loaded in src/routes/index.tsx). The fallback's
              150 ms delay (DelayedSpinner default) means cached routes swap
              in with no visible spinner; only genuinely-cold chunk downloads
              paint the loading state. */}
          <Suspense fallback={<DelayedSpinner />}>
            <Outlet context={ctx} />
          </Suspense>
        </div>
        {editsGated && (
          <div data-testid="book-loading" className="absolute inset-0 z-10 bg-canvas/70">
            <div className="sticky top-16">
              {castHeld && unreadableBookId === bookId ? (
                <p className="py-12 text-center text-sm text-ink/70">{HELD_BOOK_UNREADABLE}</p>
              ) : inUseBook?.bookId === bookId ? null : (
                <DelayedSpinner
                  label={castHeld ? 'Updating the cast after a voice was deleted…' : 'Loading this book…'}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {/* Plan 124 — build-version footer. Last in-flow child of the shell so it
          sits at the bottom of page content on every stage. The fixed MiniPlayer
          (ready stage) floats over the root's reserved bottom padding (pb-20, or
          the player's measured --mini-player-h + 1.75rem), so it doesn't occlude
          this footer. */}
      <BuildStamp />

      <ToastStack />
      {/* Plan 291 (#4031) — the one status region for the paused-edits banner. */}
      <CastEditsPausedStatus />

      {stageKind === 'ready' && bookId && (
        <MiniPlayer
          /* #3519 — no chapter while gated, so the player renders nothing and
             saves nothing against the stage's book from a held chapter. It
             stays mounted: its book-switch flush of listening time still runs. */
          chapter={editsGated ? null : trackChapter}
          bookId={bookId}
          autoSeekToIssues={view === 'generate'}
          onClose={() => dispatch(uiActions.setCurrentTrack(null))}
          onPrev={() => prevTrack && dispatch(uiActions.setCurrentTrack(prevTrack.id))}
          onNext={() => nextTrack && dispatch(uiActions.setCurrentTrack(nextTrack.id))}
          prevAvailable={prevTrack != null}
          nextAvailable={nextTrack != null}
          /* fs-15 / Task 4 — auto-finish: only fire when the currently-loaded
             chapter IS the final listenable chapter so mid-book chapter ends
             don't incorrectly mark the book finished. */
          onCrossedFinish={
            finalListenable != null && trackChapter?.id === finalListenable.id
              ? () => {
                  dispatch(continueListeningActions.dismiss(bookId));
                  void api.setShelfStatus(bookId, { finished: true }).catch((err) => {
                    console.warn(
                      '[layout] setShelfStatus finished failed',
                      (err as Error).message,
                    );
                  });
                }
              : undefined
          }
        />
      )}

      {ui.matchDetailFor && !editsGated && (
        <MatchDetailDrawer
          character={matchCharacter}
          voice={matchVoice}
          matchedCharacterName={
            priorRoster.find(
              (e) =>
                e.bookId === matchCharacter?.matchedFrom?.bookId &&
                e.id === matchCharacter?.matchedFrom?.characterId,
            )?.name
          }
          onClose={() => dispatch(uiActions.setMatchDetailFor(null))}
          onConfirm={() => dispatch(uiActions.setMatchDetailFor(null))}
          onDecline={() => {
            if (ui.matchDetailFor) void dispatch(declineMatchFlow(ui.matchDetailFor));
            dispatch(uiActions.setMatchDetailFor(null));
          }}
        />
      )}
      {ui.startGenPrompt && !editsGated && (
        <StartGenerationModal
          defaultTier={
            characters.some((c) => c.ttsModelKey === 'qwen3-tts-1.7b')
              ? 'qwen3-tts-1.7b'
              : 'qwen3-tts-0.6b'
          }
          qwen17bInstalled={ttsLifecycle.qwen1_7bInstalled}
          busy={startGenBusy}
          onClose={() => dispatch(uiActions.closeStartGenPrompt())}
          onConfirm={async (tier) => {
            /* Apply the chosen tier to the whole cast (authoritative over any
               existing per-character pins), then start. 1.7B → pin; 0.6B →
               clear (null). Qwen members only — the tier is ignored for other
               engines (server `routeFor`). voiceId ?? id is the storage key the
               cast/tier endpoint matches on (server matches `voiceId ?? id`),
               so voiceId-less characters are covered too.

               Three sinks must converge so a single pick can't leave the session
               reading one tier while the cast (or the queue dispatcher fallback
               at queue-dispatcher-middleware:243) reads another:

                 1. `ui.ttsModelKey` — session default; mirrors in the engine
                    badge / Fix-audio header / drift-report / profile-drawer /
                    rebaseline-modal / script-review / confirm-cast / voices
                    picker. `setTtsModelKey` flips `ttsModelKeyExplicit=true`
                    so settings-hydration can't silently rewind an in-flight
                    pick (Finding 5 in the adversarial review: an explicit 0.6B
                    pick is now the "no auto-upgrade" signal — the
                    resetSelectedModelToDefault affordance on the override
                    badge remains the recovery path).
                 2. Cast pins via `api.setCastTier` (server-side cast.json
                    write, series-scoped) and the redux mirror via
                    `updateCharacter` — these win on the server for
                    explicitly-pinned characters.
                 3. `requestStartGeneration` reads `ui.ttsModelKey` via the
                    queue dispatcher's `e.modelKey ?? ui.ttsModelKey` fallback,
                    so any chapter enqueued without a per-entry `modelKey`
                    override (narrator lines, new chapters, queued entries)
                    automatically tracks the picked tier once (1) lands.

               Guard rail: picking 1.7B when no Qwen character has a designed
               voice would seed a session default that nothing can fulfil
               (characters would silently fall back to Kokoro at synth time,
               which is the original failure mode in disguise). Refuse the
               pick with a warning toast instead. The "busy" setter is held
               back until past the guard so a refused pick can't leave the
               modal in `busy=true` on re-open (Finding 1). */
            const pin: 'qwen3-tts-1.7b' | null = tier === 'qwen3-tts-1.7b' ? 'qwen3-tts-1.7b' : null;
            const qwenMembers = characters.filter((c) => (c.ttsEngine ?? ttsEngine) === 'qwen');
            /* fe-47 — "has a designed voice" derives from the shared
               `selectUndesignedQwenCharacters` selector (the same one the
               voice-readiness gate and the cast view's `needsVoiceIds` use)
               instead of a fourth ad-hoc definition. Undesigned characters
               would have no audio on 1.7B — the guard rail below nudges the
               user toward designing voices first. */
            const undesignedQwenCharacterIds = new Set(
              selectUndesignedQwenCharacters(store.getState(), bookId ?? '').map((c) => c.id),
            );
            const eligibleQwenMembers = qwenMembers.filter(
              (c) => !undesignedQwenCharacterIds.has(c.id),
            );
            if (tier === 'qwen3-tts-1.7b' && eligibleQwenMembers.length === 0) {
              dispatch(
                notificationsActions.pushToast({
                  kind: 'warn',
                  message: 'No Qwen voice has been designed yet — design voices first or pick 0.6B to fall back to Kokoro.',
                }),
              );
              return;
            }
            setStartGenBusy(true);
            try {
              /* Sink 1 — session default. Must land before requestStartGeneration
                 so the queue dispatcher reads the picked tier on enqueue. */
              dispatch(uiActions.setTtsModelKey(tier));
              /* Sink 2 — cast pins (server-side + redux mirror). Scoped to
                 eligible members only: an undesigned 1.7B pick is refused by
                 the guard above, but for a 0.6B pick the existing pin-clearing
                 still has to touch every Qwen member regardless of design
                 state so an old 1.7B pin from a prior session is cleared. */
              const targetChars = tier === 'qwen3-tts-1.7b' ? eligibleQwenMembers : qwenMembers;
              if (bookId) await setTierForCast(bookId, targetChars, characters, pin);
              /* #3519 — saved on the server; mirrored only into the slices that hold this book. */
              if (!bookId || selectHoldsBook(store.getState(), bookId))
                targetChars.forEach((c) =>
                  dispatch(castActions.updateCharacter({ ...c, ttsModelKey: pin }, { routeBacked: true })),
                );
              setStartGenBusy(false);
              const fallbackConfirmed = ui.startGenPrompt?.fallbackConfirmed;
              dispatch(uiActions.closeStartGenPrompt());
              dispatch(uiActions.requestStartGeneration({ fallbackConfirmed }));
            } catch {
              setStartGenBusy(false);
              dispatch(
                notificationsActions.pushToast({
                  kind: 'error',
                  message: "Couldn't apply the voice model. Please try again.",
                }),
              );
            }
          }}
        />
      )}
      {!editsGated && <VoiceReadinessGateModal />}
      {!editsGated && <CloneReadinessGateModal />}
      {ui.regenChapter && !editsGated && (
        <RegenerateModal
          chapter={ui.regenChapter}
          defaultScope={ui.regenInitialScope ?? 'this'}
          forwardCount={forwardRegenChapters(chapters, ui.regenChapter!.id).length}
          forwardDurationSec={forwardRegenChapters(chapters, ui.regenChapter!.id).reduce(
            (acc, c) => acc + parseDuration(c.duration),
            0,
          )}
          defaultModelKey={ui.ttsModelKey}
          onClose={() => dispatch(uiActions.setRegenChapter(null))}
          onConfirm={({ reason, scope, note, modelKey }) => {
            const chapter = ui.regenChapter;
            /* Close the regen modal first so the reverse-guard modal
               (rendered below) doesn't stack on top of it. */
            dispatch(uiActions.setRegenChapter(null));
            reverseAnalyzerGuard(() => {
              if (chapter && bookId) {
                /* Plan 102 — expand 'forward' at enqueue time into one
                   queue entry per affected chapter so the user can
                   reorder each one individually in the modal. 'this'
                   stays a single entry. */
                const targetIds =
                  scope === 'forward'
                    ? forwardRegenChapters(chapters, chapter.id).map((c) => c.id)
                    : [chapter.id];
                dispatch(
                  changeLogActions.appendLogEvent(
                    buildChapterRegenEvent({
                      chapter,
                      scope,
                      reason,
                      note,
                      affectedChapterCount: targetIds.length,
                    }),
                  ),
                );
                /* Server requires unique entry ids. Prefix with source +
                   chapter id + a short rand suffix so the same chapter
                   can be enqueued twice from different sessions without
                   colliding. */
                const rand = Math.random().toString(36).slice(2, 8);
                void dispatch(
                  enqueueQueueEntries(
                    targetIds.map((chapterId) => ({
                      id: `regen-modal-${bookId}-${chapterId}-${rand}`,
                      bookId,
                      chapterId,
                      scope: 'this',
                      /* #4 — per-regenerate model override (e.g. Qwen 1.7B);
                         the dispatcher falls back to ui.ttsModelKey when absent. */
                      modelKey,
                    })),
                  ),
                );
              }
              dispatch(uiActions.changeView('generate'));
            });
          }}
        />
      )}
      {ui.regenCharacterCtx && !editsGated && (
        <CharacterRegenerateModal
          character={regenCharacter}
          chapters={chapters}
          onClose={() => dispatch(uiActions.setRegenCharacterCtx(null))}
          onConfirm={({ characterId, chapterIds, reason, note, preview }) => {
            dispatch(uiActions.setRegenCharacterCtx(null));
            if (chapterIds.length === 0) return;
            reverseAnalyzerGuard(() => {
              if (!bookId) return;
              const rand = Math.random().toString(36).slice(2, 8);
              if (preview) {
                /* Opt-in A/B preview: render ONLY the first affected chapter
                   and stash the rest in ui.previewRegen. On chapter_complete
                   the generation-stream middleware opens the diff player;
                   Approve fans the rest out (approvePreviewSideEffects via
                   RevisionDiffPlayer onAccept), Reject restores the preview
                   chapter. The change-log entry + the rest of the chapters
                   wait until Approve. */
                void dispatch(
                  startPreviewRegen({
                    bookId,
                    characterId,
                    characterName: regenCharacter?.name ?? characterId,
                    chapterIds,
                    reason,
                    note,
                  }),
                );
              } else {
                /* Regenerate every affected chapter now — whole-chapter
                   renders applied immediately, no A/B gate. */
                if (regenCharacter) {
                  dispatch(
                    changeLogActions.appendLogEvent(
                      buildCharacterRegenEvent({ character: regenCharacter, chapterIds, reason, note }),
                    ),
                  );
                }
                void dispatch(
                  enqueueQueueEntries(
                    chapterIds.map((chId) => ({
                      id: `regen-char-${bookId}-${characterId}-${chId}-${rand}`,
                      bookId,
                      chapterId: chId,
                      scope: 'this' as const,
                    })),
                  ),
                );
              }
              dispatch(uiActions.changeView('generate'));
            });
          }}
        />
      )}
      {ui.showDriftReport && !editsGated && (
        <DriftReportModal
          /* Multi-book grouping: each entry in driftGroupsByBook is one
             book's pre-grouped (character × snapshot) drift cards. Cast
             slice only carries the active book's characters today —
             cross-book groups fall back to the embedded
             `group.current.name` for display. Memoised so referential
             equality survives unrelated re-renders. */
          groupsByBook={driftGroupsByBookView}
          voices={voices}
          filterCharacterId={ui.driftReportCharacterFilter}
          onClearFilter={() => dispatch(uiActions.clearDriftReportCharacterFilter())}
          scope={ui.driftReportScope}
          onScopeChange={(scope) => dispatch(uiActions.setDriftReportScope(scope))}
          seriesAvailable={driftSeriesAvailable}
          onClose={() => dispatch(uiActions.setShowDriftReport(false))}
          /* Drift "Regenerate" → an immediate whole-chapter regen (plan 114:
             the per-character path was removed). The drifted chapter is
             re-rendered in full and applied directly — no A/B gate (the
             opt-in preview is anchored to the profile-change flow). */
          onRegenerateChapter={(evBookId, charId, chapterId) => {
            dispatch(uiActions.setShowDriftReport(false));
            /* The series scope lists the other books' events: queue the
               event's own book, and only the open book has a cast and a
               change log to name the character in or a Generate view to land
               on. */
            const ownBook = evBookId === bookId;
            const character = ownBook ? characters.find((c) => c.id === charId) : undefined;
            reverseAnalyzerGuard(() => {
              if (character) {
                dispatch(
                  changeLogActions.appendLogEvent(
                    buildCharacterRegenEvent({
                      character,
                      chapterIds: [chapterId],
                      reason: 'voice',
                      note: 'Regenerated from the drift report.',
                    }),
                  ),
                );
              }
              const rand = Math.random().toString(36).slice(2, 8);
              void dispatch(
                enqueueQueueEntries([
                  {
                    id: `drift-regen-${evBookId}-${charId}-${chapterId}-${rand}`,
                    bookId: evBookId,
                    chapterId,
                    scope: 'this',
                  },
                ]),
              );
              if (ownBook) dispatch(uiActions.changeView('generate'));
            });
          }}
          /* Plan 20 C1+C2: severe drift events skip the confirmation click.
             Same change-log entry + an immediate whole-chapter regen (plan
             114 — no per-character scope). The reverse local-analyzer guard
             still gates the action so a live local analysis prompts before
             TTS starts. */
          onAutoQueueRegenerate={(evBookId, charId, chapterId) => {
            dispatch(uiActions.setShowDriftReport(false));
            /* The series scope lists the other books' events: queue the
               event's own book, and only the open book has a cast and a
               change log to name the character in or a Generate view to land
               on. */
            const ownBook = evBookId === bookId;
            const character = ownBook ? characters.find((c) => c.id === charId) : undefined;
            reverseAnalyzerGuard(() => {
              if (character) {
                dispatch(
                  changeLogActions.appendLogEvent(
                    buildCharacterRegenEvent({
                      character,
                      chapterIds: [chapterId],
                      reason: 'voice',
                      note: 'Auto-queued from severe drift event.',
                    }),
                  ),
                );
              }
              const rand = Math.random().toString(36).slice(2, 8);
              void dispatch(
                enqueueQueueEntries([
                  {
                    id: `drift-auto-${evBookId}-${charId}-${chapterId}-${rand}`,
                    bookId: evBookId,
                    chapterId,
                    scope: 'this',
                  },
                ]),
              );
              if (ownBook) dispatch(uiActions.changeView('generate'));
            });
          }}
          onDismiss={(eventId) => void dispatch(dismissDriftOp(eventId))}
        />
      )}
      {profileCharacter &&
        !editsGated &&
        (() => {
          /* Build the manual-link picker's prior-roster list. Drop any
           candidate the cast has already pinned to a canonical identity —
           either an exact matchedFrom hit OR a shared canonical voiceId, so
           ALL of a recurring character's prior-book copies collapse out of
           the picker once any one of them is linked (otherwise the same
           person lingers under every other volume's name). See
           filterLinkablePriorCandidates for the full rule. */
          const priorRoster = bookId ? (priorRosterByBook.get(bookId) ?? []) : [];
          const mergeCandidatesPrior = filterLinkablePriorCandidates(characters, priorRoster).map(
            (p) => ({ id: p.id, name: p.name, bookId: p.bookId, bookTitle: p.bookTitle }),
          );
          return (
            <ProfileDrawer
              /* #6886 — one drawer per character: what is staged for one never reaches the next. */
              key={`${bookId}:${profileCharacter.id}`}
              character={profileCharacter}
              voice={profileVoice ?? undefined}
              bookId={bookId ?? undefined}
              mergeCandidates={
                bookId ? characters.filter((c) => c.id !== profileCharacter.id) : undefined
              }
              mergeCandidatesPrior={bookId ? mergeCandidatesPrior : undefined}
              onMerge={
                bookId
                  ? async (sourceId, targetId) => {
                      const send = async (confirmLastVoice?: true) => {
                        let lastVoice: LastVoice | undefined;
                        await dispatch(
                          mergeKeepingSaves(
                            bookId,
                            () =>
                              api.mergeCharacters({
                                bookId,
                                sourceId,
                                targetId,
                                ...(confirmLastVoice ? { confirmLastVoice } : {}),
                              }),
                            (res) => {
                              if ('lastVoice' in res) {
                                lastVoice = res.lastVoice;
                                return;
                              }
                              dispatch(
                                castActions.applyMerge({
                                  characters: res.characters,
                                  sourceId,
                                  targetId,
                                }),
                              );
                              /* Source character has just disappeared from the cast — drop
                                 the drawer so React doesn't try to render a profile for a
                                 missing id on the next pass. */
                              dispatch(uiActions.setOpenProfileId(null));
                            },
                          ),
                        );
                        return lastVoice;
                      };
                      try {
                        return await askingLastVoice(
                          { title: 'Merge these characters?', confirmLabel: 'Merge' },
                          send,
                        );
                      } catch (err) {
                        /* #5609 — nothing was sent: the drawer shows why, and the kept
                           save stays. */
                        if ((err as Error).message === SAVE_FAILED_BEFORE_MERGE) throw err;
                        /* Plan 291 (C3) — a failed merge may have finished its
                           other writes: re-read the cast. R55 — a merge refused
                           while an analysis runs takes the read-only path instead. */
                        if (!dispatch(handleCastIdentityBusy(bookId, err))) {
                          void dispatch(rehydrateCastAfterAnalysis(bookId));
                        }
                        throw err;
                      }
                    }
                  : undefined
              }
              onLinkPrior={
                bookId
                  ? async (sourceId, targetBookId, targetCharacterId) => {
                      const send = async (confirmLastVoice?: true) => {
                      const openBook = {
                        manuscriptId: selectLoadedBook(store.getState()).loadedManuscriptId as string,
                      };
                      const before = store.getState().cast.characters;
                      const res = await api.linkPriorCharacter({
                        bookId,
                        sourceCharacterId: sourceId,
                        targetBookId,
                        targetCharacterId,
                        ...(confirmLastVoice ? { confirmLastVoice } : {}),
                      });
                      if ('lastVoice' in res) return res.lastVoice;
                      sayFollowers(dispatch, res.followers);
                      /* Review pass 3 -- the cast slice holds ONE book: the link is
                         already saved on the server, so mirror it only if that book
                         is still the open one (else a same-id row of the book now
                         open would take it, and its next autosave would save it). */
                      if (!selectIsOpenBook(store.getState(), openBook)) return;
                      /* The voices first: `takeCastVoices` leaves a row alone whose
                         voice or link no longer is what the request was made from. */
                      dispatch(takeCastVoices(before, res.castVoices));
                      dispatch(
                        castActions.applyManualMatch({
                          characterId: sourceId,
                          matchedFrom: res.matchedFrom,
                          voiceId: res.voiceId,
                          profile: res.profile,
                        }),
                      );
                      /* Close so the user lands back on the confirm card and can see
               the "Continuity preserved" footer + "Sync profile" checkbox
               that the new matchedFrom triggers (none on a locked or tuned
               row, which records no matchedFrom). Mirrors onMerge's close. */
                      dispatch(uiActions.setOpenProfileId(null));
                      };
                      return await askingLastVoice(
                        { title: 'Link these characters?', confirmLabel: 'Link' },
                        send,
                      );
                    }
                  : undefined
              }
              onUnlinkAlias={
                bookId
                  ? async (sourceCharacterId, aliasName, destination) => {
                      if (destination.mode === 'split') {
                        let res;
                        try {
                          res = await api.unlinkAlias({
                            bookId,
                            sourceCharacterId,
                            aliasName,
                          });
                        } catch (err) {
                          /* R57 — a split mints a new character, which the server refuses
                             while an analysis runs (R55): the read-only path. */
                          dispatch(handleCastIdentityBusy(bookId, err));
                          throw err;
                        }
                        /* #3519 — neither the row nor the Reassign Lines modal over another book. */
                        if (!selectHoldsBook(store.getState(), bookId)) return;
                        dispatch(
                          castActions.applyUnlinkAlias({
                            sourceCharacterId,
                            aliasName,
                            newCharacter: res.newCharacter,
                            leftShare: res.leftShare,
                          }),
                        );
                        /* Open the Reassign Lines modal so the user can move
                           the freed-up alias's lines off the source character. The
                           drawer stays open behind it — closing the modal returns
                           the user to the drawer where they can confirm the chip
                           is gone. */
                        setReassignSource({
                          kind: 'unlink',
                          impactedChapters: res.impactedChapters,
                          aliasCharacterId: res.newCharacter.id,
                        });
                      } else {
                        const { targetCharacterId } = destination;
                        const res = await api.repointAlias({
                          bookId,
                          sourceCharacterId,
                          aliasName,
                          targetCharacterId,
                        });
                        if (!selectHoldsBook(store.getState(), bookId)) return; // #3519
                        dispatch(
                          castActions.applyRepointAlias({
                            sourceCharacterId,
                            aliasName,
                            targetCharacterId,
                            leftShare: res.leftShare,
                          }),
                        );
                        /* Same reassign-lines follow-up as the split path, but
                           the alias's lines land on the existing target
                           character rather than a freshly-split-off one. */
                        setReassignSource({
                          kind: 'unlink',
                          impactedChapters: res.impactedChapters,
                          aliasCharacterId: targetCharacterId,
                        });
                      }
                    }
                  : undefined
              }
              onAddAlias={
                bookId
                  ? async (characterId, aliasName) => {
                      await api.addAlias({ bookId, characterId, aliasName });
                      if (!selectHoldsBook(store.getState(), bookId)) return; // #3519
                      dispatch(castActions.applyAddAlias({ characterId, aliasName }));
                    }
                  : undefined
              }
              /* Dispatch-only — unlike onAddAlias (whose dedicated server
                 endpoint predates the persist-rule approach), the
                 cast/renameCharacter persistence rule round-trips the new
                 name + demoted alias to cast.json on its own. The matching
                 name_change activity event is appended here (the change-log
                 persist rule fans it to change-log.json). */
              onRename={
                bookId
                  ? (characterId, name) => {
                      const oldName = profileCharacter?.name ?? '';
                      dispatch(castActions.renameCharacter({ characterId, name }));
                      /* Mirror the reducer's no-op guard so a name unchanged
                         apart from case/whitespace doesn't spam the log. */
                      if (oldName && oldName.trim().toLowerCase() !== name.trim().toLowerCase()) {
                        dispatch(
                          changeLogActions.appendLogEvent(
                            buildNameChangeEvent({ oldName, newName: name.trim() }),
                          ),
                        );
                      }
                    }
                  : undefined
              }
              duplicateOther={
                profileDuplicateOriented
                  ? {
                      name: profileDuplicateOriented.far.voice.character,
                      bookTitle: profileDuplicateOriented.far.voice.bookTitle,
                    }
                  : null
              }
              onReviewDuplicate={
                profileDuplicateOriented ? () => setDuplicateReviewOpen(true) : undefined
              }
              renderedFallbackEngine={renderedFallbackByCharacter?.[profileCharacter.id]}
              qwen17bAvailable={ttsLifecycle.qwen1_7b.state === 'ready'}
              onReassignLines={(characterId) =>
                setReassignSource({ kind: 'character', characterId })
              }
              onClose={() => dispatch(uiActions.setOpenProfileId(null))}
              onSave={(updated, meta) => {
                const prior = profileCharacter;
                dispatch(
                  castActions.setCharacters(
                    characters.map((c) => (c.id === updated.id ? updated : c)),
                  ),
                );
                /* Only log a tune event when the drawer actually saved a tuned
               voice — the drawer also fires onSave from the "Discard"-less
               identity edits via the same path, and we don't want to spam
               the audit trail when no real tuning happened. */
                if (updated.voiceState === 'tuned') {
                  dispatch(
                    changeLogActions.appendLogEvent(
                      buildVoiceTuneEvent({
                        character: updated,
                        hadConflict: meta.hadConflict,
                        voiceStays: meta.voiceStays,
                      }),
                    ),
                  );
                }
                /* Stale-audio detection: did any voice-driving field change,
               and does the character speak in any already-rendered
               (`state === 'done'`) chapter? Both must hold for the
               banner to fire. Drives the same regen pipeline the
               CharacterRegenerateModal does but bypasses the modal
               step + the 30s drift poll wait. */
                if (prior) {
                  const voiceChanged =
                    prior.voiceId !== updated.voiceId ||
                    prior.gender !== updated.gender ||
                    prior.ageRange !== updated.ageRange ||
                    JSON.stringify(prior.tone ?? {}) !== JSON.stringify(updated.tone ?? {}) ||
                    /* Plan 108 — a per-character engine swap, a persona
                       (voiceStyle) edit, or any per-engine override change
                       also invalidates rendered audio. The server drift
                       detector catches engine/resolved-voice changes; this
                       fires the immediate in-session nudge. */
                    (prior.ttsEngine ?? undefined) !== (updated.ttsEngine ?? undefined) ||
                    (prior.voiceStyle ?? '') !== (updated.voiceStyle ?? '') ||
                    JSON.stringify(prior.overrideTtsVoices ?? {}) !==
                      JSON.stringify(updated.overrideTtsVoices ?? {});
                  if (voiceChanged) {
                    const affectedChapters = renderedChaptersForCharacter(updated.id, chapters);
                    if (affectedChapters.length > 0) {
                      dispatch(
                        uiActions.setStaleAudio({
                          characterId: updated.id,
                          characterName: updated.name,
                          chapterIds: affectedChapters,
                          bookId: bookId ?? undefined,
                        }),
                      );
                    }
                  }
                }
                dispatch(uiActions.setOpenProfileId(null));
              }}
              onLock={(character) => {
                /* Idempotent: clicking Lock when already locked is a no-op for
               the slice but still useful as a manual re-acknowledge — but
               the change-log entry would be redundant, so skip it. */
                if (character.voiceState === 'locked') return;
                dispatch(castActions.lockVoice(character.id));
                dispatch(changeLogActions.appendLogEvent(buildVoiceLockEvent({ character })));
              }}
              onShowMatchDetail={(id) => dispatch(uiActions.setMatchDetailFor(id))}
              onRegenerateCharacter={(charId) =>
                dispatch(uiActions.setRegenCharacterCtx({ characterId: charId }))
              }
              onFixAudio={(charId) => setFixAudioFor(charId)}
            />
          );
        })()}

      {/* fe-8 — duplicate-review modal opened from the profile-drawer chip.
          Pre-populated with the open character (near) + its cross-book
          partner (far, hydrated on open). On a successful link/variant the
          modal already dispatches the near-side reducer; we clear the open
          flag so a re-open recomputes against the now-suppressed candidate. */}
      <DuplicateReviewModal
        open={!editsGated && duplicateReviewOpen && duplicateReviewPair !== null}
        pair={duplicateReviewPair}
        loading={duplicateReviewLoading}
        onClose={() => setDuplicateReviewOpen(false)}
        onResolved={() => {
          setDuplicateReviewOpen(false);
          setForeignCast(null);
        }}
      />

      {lastVoiceDialog}

      {reassignSource && !editsGated && (
        <ReassignLinesModal source={reassignSource} onClose={() => setReassignSource(null)} />
      )}

      {/* fs-26 — per-character "Fix audio" (loudness boost / re-record splice). */}
      {fixAudioFor && bookId && !editsGated && (
        <FixCharacterAudioModal
          characterId={fixAudioFor}
          characterName={characters.find((c) => c.id === fixAudioFor)?.name ?? 'Character'}
          bookId={bookId}
          preScoped={fixAudioPreScoped ?? undefined}
          onClose={() => {
            setFixAudioFor(null);
            setFixAudioPreScoped(null);
          }}
        />
      )}
      <QueueModalContainer />

      {shownRevision && openRevision && bookId && !editsGated && (
        <RevisionDiffPlayer
          revision={shownRevision}
          bookId={bookId}
          /* D6, spec §4 — the player shows preview mode only when the
             SHOWN revision is the preview's own chapter on the preview's
             own book; a server entry for some other chapter opened while a
             preview is active stays in plain review mode. */
          mode={isPreviewEntry(ui.previewRegen, bookId, shownRevision) ? 'preview' : 'review'}
          chapter={chapters.find((c) => c.id === shownRevision.chapterId)}
          character={characters.find((c) => c.id === shownRevision.characterId)}
          busy={ui.revisionOpInFlight}
          rendering={shownRendering}
          previousMissing={previousMissingFor === shownRevision.id}
          onOpenHistory={() =>
            dispatch(uiActions.setRevisionHistoryFor({ chapterId: shownRevision.chapterId }))
          }
          onClose={() => dispatch(uiActions.setOpenRevision(null))}
          onKeepNew={
            openRevision.kind === 'server'
              ? () => {
                  void dispatch(
                    acceptRevisionOp({ bookId, revisionId: shownRevision.id, chapterId: shownRevision.chapterId }),
                  );
                }
              : undefined
          }
          onAccept={async (selection) => {
            const preview = ui.previewRegen;
            if (openRevision.kind === 'preview-stub') {
              /* Stub Approve fans the preview's side effects out directly —
                 no server entry exists to accept. */
              if (preview) await dispatch(approvePreviewSideEffects(preview));
              dispatch(uiActions.setOpenRevision(null));
              return;
            }
            const chapterId = shownRevision.chapterId;
            const out = await dispatch(
              acceptRevisionOp({ bookId, revisionId: shownRevision.id, chapterId, selection }),
            );
            /* Profile-regen preview Approved → fan the remaining affected
               chapters out as straight whole-chapter regens (no further A/B),
               but only once the server confirmed the accept. */
            if (out.ok && preview && isPreviewEntry(preview, bookId, shownRevision)) {
              await dispatch(approvePreviewSideEffects(preview));
            }
          }}
          onReject={async () => {
            if (openRevision.kind === 'preview-stub') {
              /* Stub Reject restores the preserved previous take when one
                 exists; otherwise it's just a close. No server entry to
                 reject. */
              const preview = ui.previewRegen;
              if (preview) void dispatch(restoreUnrecordedPreview(preview));
              return;
            }
            const chapterId = shownRevision.chapterId;
            const out = await dispatch(rejectRevisionOp({ bookId, revisionId: shownRevision.id, chapterId }));
            if (out.ok && isPreviewEntry(ui.previewRegen, bookId, shownRevision)) {
              dispatch(uiActions.setPreviewRegen(null));
            }
            if (!out.ok && out.code === 'no_previous_audio') setPreviousMissingFor(shownRevision.id);
          }}
        />
      )}
      {ui.revisionHistoryFor && (
        <RevisionTimelineModal
          chapterId={ui.revisionHistoryFor.chapterId}
          chapterTitle={
            ui.revisionHistoryFor.chapterId != null
              ? chapters.find((c) => c.id === ui.revisionHistoryFor!.chapterId)?.title
              : undefined
          }
          characters={characters}
          onClose={() => dispatch(uiActions.setRevisionHistoryFor(null))}
        />
      )}
      {resultDialog && (
        <ConfirmDialog
          open={resultDialog.open}
          eyebrow={resultDialog.eyebrow}
          title={resultDialog.title}
          icon={
            resultDialog.kind === 'error' ? (
              <IconWarning className="w-4 h-4" />
            ) : (
              <IconRefresh className="w-4 h-4" />
            )
          }
          variant={resultDialog.kind === 'error' ? 'danger' : 'default'}
          body={resultDialog.body}
          primaryLabel={resultDialog.kind === 'info' ? resultDialog.primaryLabel : undefined}
          onPrimaryAction={resultDialog.kind === 'info' ? resultDialog.onPrimary : undefined}
          primaryDisabled={resultDialogLocked}
          onClose={() => setResultDialog(null)}
        />
      )}
      {!editsGated && reverseAnalyzerGuardModal}
      {languageGuardModal}
      <TourOverlay />
    </div>
  );
}
