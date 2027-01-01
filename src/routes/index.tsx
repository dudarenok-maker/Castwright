/* react-router v6 route tree. Each route element derives its Stage from
   URL params and dispatches uiActions.hydrateFromUrl when the URL says
   something different from the current redux state. The Layout component
   owns the reverse direction (Redux→URL sync). */

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, lazy, type ReactNode } from 'react';
import {
  createHashRouter,
  createPath,
  Navigate,
  UNSAFE_DataRouterContext,
  UNSAFE_DataRouterStateContext,
  useLocation,
  useOutletContext,
  useNavigate,
  useParams,
  useSearchParams,
  type Location,
} from 'react-router';
import { useStore } from 'react-redux';
import { useAppDispatch, useAppSelector, useAppSelectorShallow, store } from '../store';
import type { RootState } from '../store';
import { uiActions } from '../store/ui-slice';
import { RESTRUCTURING_REASON, refuseIfEditsLocked, selectBookEditsLocked } from '../store/restructure-lock';
import { accountActions } from '../store/account-slice';
import { startGenerationFlow } from '../store/start-generation-flow';
import { castActions } from '../store/cast-slice';
import { resetBookSlices } from '../store/reset-book-slices';
import { chaptersActions } from '../store/chapters-slice';
import { manuscriptActions } from '../store/manuscript-slice';
import { selectHoldsBook, selectIsOpenBook } from '../store/open-book';
import { selectHeldBookId, selectLoadedBook } from '../store/loaded-book-slice';
import { libraryActions } from '../store/library-slice';
import { changeLogActions } from '../store/change-log-slice';
import { hydrateBookExports } from '../store/exports-middleware';
import {
  beginFullRead,
  castEraClearedSince,
  castWrittenSince,
  dropRetainedSaves,
  flushBookPersistence,
} from '../store/persistence-middleware';
import { handleCastIdentityBusy, rehydrateCastAfterAnalysis, selectCastReadOnly } from '../store/cast-gate';
import { bookMetaActions, selectEffectiveMeta, selectIsDirty } from '../store/book-meta-slice';
import { revisionsActions, selectDriftForBook } from '../store/revisions-slice';
import { buildCastConfirmEvent } from '../lib/change-log';
import { api } from '../lib/api';
import { THIS_BOOK_FALLBACK_TITLE, librarySyncBusyToast } from '../lib/library-sync-busy';
import { notificationsActions } from '../store/notifications-slice';
import { stageEqual } from '../lib/router';
import { countHistoryEntries } from '../lib/history-index';
import { resolveSegmentForSec } from '../lib/resolve-segment-for-sec';
import { buildAnalyzerPickerGroups, displayRunModel, optionsIncludeModel } from '../lib/models';
import { modelLabel } from '../lib/model-label';
import { fetchAnalyzerModels } from '../store/account-slice';
import { Layout, type LayoutContext } from '../components/layout';
import { MergeCover } from '../components/merge-cover';
import { BOOK_READ_TIMEOUT_MS, readWithRetry, within } from '../lib/book-read';
import { PairShell } from '../views/pair';
import { useLocalAnalyzerGuard } from '../hooks/use-local-analyzer-guard';
/* Plan 89 C5 — route-leaf views are lazy-loaded so the initial library route
   bundle no longer pulls in the manuscript editor / generation / listen /
   cast / etc. code. Each view becomes its own chunk; a shared Suspense
   boundary in Layout shows a DelayedSpinner if the chunk takes >150 ms
   (so warm cache navigations don't flash a spinner).
   The non-route-leaf views (BookLibraryView, ConfirmMetadataView,
   ConfirmCastView) are still eagerly imported — they fall under conditional
   sub-routes (ReadyRoute's switch, UploadRoute's conditional) where the
   eager cost is negligible OR they are the landing route and lazy-loading
   them would only slow first paint. */
import { importGenerationView, importUploadView } from './prefetch';
const UploadView = lazy(() => importUploadView().then((m) => ({ default: m.UploadView })));
const AnalysingView = lazy(() =>
  import('../views/analysing').then((m) => ({ default: m.AnalysingView })),
);
import { ConfirmCastView } from '../views/confirm-cast';
const ManuscriptView = lazy(() =>
  import('../views/manuscript').then((m) => ({ default: m.ManuscriptView })),
);
const CastView = lazy(() => import('../views/cast').then((m) => ({ default: m.CastView })));
const LibraryView = lazy(() => import('../views/voices').then((m) => ({ default: m.LibraryView })));
const GenerationView = lazy(() =>
  importGenerationView().then((m) => ({ default: m.GenerationView })),
);
const ListenView = lazy(() => import('../views/listen').then((m) => ({ default: m.ListenView })));
import { BookLibraryView } from '../views/book-library';
import { ConfirmMetadataView } from '../views/confirm-metadata';
const ChangeLogView = lazy(() =>
  import('../views/change-log').then((m) => ({ default: m.ChangeLogView })),
);
const AccountView = lazy(() =>
  import('../views/account').then((m) => ({ default: m.AccountView })),
);
const RestructureView = lazy(() =>
  import('../views/restructure').then((m) => ({ default: m.RestructureView })),
);
const AdminView = lazy(() =>
  import('../views/admin').then((m) => ({ default: m.AdminView })),
);
const ModelManagerView = lazy(() =>
  import('../views/model-manager').then((m) => ({ default: m.ModelManagerView })),
);
const SetupView = lazy(() => import('../views/setup').then((m) => ({ default: m.SetupView })));
const AboutView = lazy(() =>
  import('../views/about').then((m) => ({ default: m.AboutView })),
);
const AdvancedView = lazy(() =>
  import('../views/advanced').then((m) => ({ default: m.AdvancedView })),
);
const ReleaseNotesView = lazy(() =>
  import('../views/release-notes').then((m) => ({ default: m.ReleaseNotesView })),
);
const HelpView = lazy(() =>
  import('../views/help').then((m) => ({ default: m.HelpView })),
);
const StatsView = lazy(() =>
  import('../views/stats').then((m) => ({ default: m.StatsView })),
);
import { ChapterExclusionList } from '../components/chapter-exclusion-list';
import { AnalyzerModelOverrideBadge } from '../components/analyzer-model-override-badge';
import { chapterSlug, FRONT_MATTER_WORD_THRESHOLD } from '../lib/chapter-heuristics';
import { parseChapterParam } from '../lib/chapter-param';
import { POLL_TIMEOUT_MS } from '../hooks/use-install-job-poll';
import type { Character, Stage, View } from '../lib/types';

const VALID_VIEWS: View[] = [
  'manuscript',
  'cast',
  'library',
  'generate',
  'listen',
  'log',
  'restructure',
];

/* Per address, the store's stage when it was first rendered; null once that
   address has been handled. */
const stageAtArrival = new WeakMap<Location, Stage | null>();

/* Per-route URL → Redux sync (#7025). An address is written at most once, and
   not at all when the stage has changed since it arrived (the store is then the
   newer one, and Layout moves the address) or when the router has already gone
   on to another address. React can run this late (a slow render, a view whose
   code is still loading) or again (Suspense re-runs layout effects when it
   shows its content again). A layout effect, so no click lands between the
   commit and the write. */
function useHydrateStage(derived: Stage) {
  const dispatch = useAppDispatch();
  /* Both contexts are null under a plain MemoryRouter (tests). The router's own
     location is a new object per navigation; `useLocation` hands back the same
     one when an address without a key of its own (a plain link, a typed address)
     returns before its page was left (#7074). */
  const shown = useLocation();
  const location = useContext(UNSAFE_DataRouterStateContext)?.location ?? shown;
  const appRouter = useContext(UNSAFE_DataRouterContext)?.router;
  if (!stageAtArrival.has(location)) stageAtArrival.set(location, store.getState().ui.stage);
  useLayoutEffect(() => {
    const { stage } = store.getState().ui;
    if (stage !== stageAtArrival.get(location)) return;
    if (appRouter && createPath(appRouter.state.location) !== createPath(location)) return;
    stageAtArrival.set(location, null);
    if (!stageEqual(stage, derived)) dispatch(uiActions.hydrateFromUrl(derived));
  });
}

export function BooksRoute() {
  useHydrateStage({ kind: 'books' });
  const dispatch = useAppDispatch();
  const library = useAppSelector((s) => s.library);
  const bookId = useAppSelector((s) => (s.ui.stage as { bookId?: string }).bookId ?? null);
  /* Live stage read for the post-await "is the wiped book open?" guards: the
     render-time `bookId` is always null on the Library, so a book opened while a
     wipe RPC was in flight would keep its pre-wipe revisions (#3395 pass 6, O1). */
  const reduxStore = useStore<RootState>();
  const openBookId = () => (reduxStore.getState().ui.stage as { bookId?: string }).bookId;
  const { showInfo, showError, pushToast } = useOutletContext<LayoutContext>();

  return (
    <BookLibraryView
      authors={library.authors}
      activeBookId={bookId}
      onOpenBook={(b) =>
        dispatch(
          uiActions.openBook({ id: b.bookId, status: b.status, manuscriptId: b.manuscriptId }),
        )
      }
      onDeleteBook={async (b) => {
        try {
          await api.deleteBook(b.bookId, b.idFromFolder, b.folder);
        } catch (err) {
          showError(`Couldn't delete "${b.title}"`, (err as Error).message, 'Delete');
          /* #7017 — the row can be gone already, deleted in another tab. */
          const res = await api.getLibrary().catch(() => null);
          if (res) dispatch(libraryActions.hydrate(res));
          return;
        }
        /* #7017 — a row whose id was made from its folder name can share it with a
           healthy book. The healthy one is still there, and everything this page
           holds under the id is its, so only the library list is read again. */
        const idStillInUse =
          b.idFromFolder === true &&
          reduxStore.getState().library.books.some((o) => o.bookId === b.bookId && !o.idFromFolder);
        if (!idStillInUse) {
          /* The book is gone: forget its revisions cache so a later re-import
             under the same id reads as a different book (OD31: and drop its
             preview — the new take stays live, nothing is restored). Its kept
             saves go too, for hygiene: a re-import's new edit epoch already
             makes the server refuse them (plan 289, D8b). Dropping them also
             forgets the book's details draft and commit snapshot (#3784 P12-1):
             a re-import from the book's own bundle keeps both of its ids. */
          dispatch(revisionsActions.forgetBook(b.bookId));
          dispatch(dropRetainedSaves(b.bookId));
          dispatch(uiActions.clearPreviewForBook(b.bookId));
          /* #3784 P12-3 — the other slices may still hold the deleted book under
             its id, and a bundle import touches none of them, so a re-import's
             next open would read only its revisions and show (and write back)
             the deleted book. Mark it so that open reads it in full. */
          dispatch(bookMetaActions.markNeedsFullRead({ bookId: b.bookId, libraryReread: true }));
          /* #3841 — the slices may still hold the deleted book. A bundle re-import
             keeps both its ids, so its reopen would read only revisions and show
             (and write back) the deleted roster. Resetting them makes that reopen
             a full read. Read live; non-persisted actions only. */
          if (selectHeldBookId(reduxStore.getState()) === b.bookId) {
            resetBookSlices(dispatch, b.bookId);
          }
        }
        const res = await api.getLibrary().catch(() => null);
        if (res) dispatch(libraryActions.hydrate(res));
        if (!idStillInUse && openBookId() === b.bookId) dispatch(uiActions.goHome());
      }}
      onEditBook={async (b, patch) => {
        try {
          await api.putBookState(b.bookId, { slice: 'state', patch });
        } catch (err) {
          showError(`Couldn't update "${b.title}"`, (err as Error).message, 'Edit');
          return;
        } finally {
          /* Plan 289 (D7) — a write the persistence middleware never sees: the
             book's slices may still be in memory, so its next open (or now, if it
             is open) reads it in full rather than keeping the old details. Marked
             on a rejection too: a PUT that landed but lost its response has an
             unknown outcome, and an extra full read is cheap. */
          dispatch(bookMetaActions.markNeedsFullRead({ bookId: b.bookId, libraryReread: true }));
        }
        const res = await api.getLibrary().catch(() => null);
        if (res) dispatch(libraryActions.hydrate(res));
      }}
      onCoverChanged={async () => {
        /* The CoverPicker modal already saved the change; just refresh
           the library so the new coverImageUrl propagates through the
           slice and other surfaces (Listen header) repaint on next mount. */
        const res = await api.getLibrary().catch(() => null);
        if (res) dispatch(libraryActions.hydrate(res));
      }}
      onReplaceManuscript={async (b, file) => {
        let result;
        try {
          result = await api.replaceManuscript(b.bookId, file);
        } catch (err) {
          showError(`Couldn't replace "${b.title}"`, (err as Error).message, 'Replace');
          return;
        }
        /* Server wiped cast.json + revisions + audio + cache — mirror the
           reparse handler's redux reset so a stale open-book view can't show
           pre-replace state. */
        /* hydrateCharacters, not the persisted setCharacters: the await above may
           have let the user open another book, and a persisted reset would PUT an
           empty cast at it (#3376). Same for the re-parse reset below.
           The server reset the file to a new fileId; forgetting the cache here
           means the next read adopts it as a different book, without depending
           on the `manuscriptActions.reset()` beside it forcing a full reload
           (OD31: and drop its preview — the new take stays live). */
        if (selectHeldBookId(reduxStore.getState()) === b.bookId) {
          dispatch(castActions.hydrateCharacters([]));
          dispatch(manuscriptActions.reset());
        }
        dispatch(revisionsActions.forgetBook(b.bookId));
        dispatch(uiActions.clearPreviewForBook(b.bookId));
        if (openBookId() === b.bookId) dispatch(uiActions.goHome());
        const refreshed = await api.getLibrary().catch(() => null);
        if (refreshed) dispatch(libraryActions.hydrate(refreshed));
        showInfo({
          eyebrow: 'Replace',
          title: 'Manuscript replaced',
          body: (
            <p>
              Re-detected {result.chapterCount} chapter
              {result.chapterCount === 1 ? '' : 's'}. Designed voices were preserved where
              characters still match — confirm the cast again before generating.
            </p>
          ),
          primaryLabel: 'Open book',
          onPrimary: () => {
            const target =
              refreshed?.authors
                .flatMap((a) => a.series.flatMap((s) => s.books))
                .find((book) => book.bookId === b.bookId && !book.idFromFolder) ?? b;
            dispatch(
              uiActions.openBook({
                id: target.bookId,
                status: 'analysing',
                manuscriptId: target.manuscriptId,
              }),
            );
          },
        });
      }}
      onReparseBook={async (b) => {
        let result;
        try {
          result = await api.reparseBook(b.bookId);
        } catch (err) {
          showError(`Couldn't re-parse "${b.title}"`, (err as Error).message, 'Re-parse');
          return;
        }
        /* Server wiped cast.json + revisions.json + audio dir + analysis cache.
           Mirror that in redux so a follow-up "Analyse now" doesn't merge new
           Phase 0a cast detections on top of the previous run's roster. Also
           reset the manuscript slice — its manuscriptId+title still pin the
           layout's per-book hydration guard, which would otherwise short-
           circuit and leave the cleared slices unrefreshed when the user
           navigates back into the analysing stage.

           Gated on the LIVE held book (not the render-time stage,
           which is undefined here): the await above may have let the user open
           another book, and wiping the slices then would strand that book's
           Ready view with no identity to re-hydrate from. A different book's
           residue is not this re-parse's to clear; its own open re-reads it. */
        if (selectHeldBookId(reduxStore.getState()) === b.bookId) {
          dispatch(castActions.hydrateCharacters([]));
          dispatch(manuscriptActions.reset());
        }
        dispatch(revisionsActions.forgetBook(b.bookId));
        dispatch(uiActions.clearPreviewForBook(b.bookId));
        if (openBookId() === b.bookId) dispatch(uiActions.goHome());

        /* Kick off the library rescan in the background — it only feeds
           `updatedBook` for the onPrimary handler, which only fires
           after the user reads the dialog and clicks "Analyse now".
           Awaiting it before showing the dialog used to tack 300ms-1s
           onto the perceived re-parse latency, depending on workspace
           size. The dialog has everything it needs from `result`
           already. */
        const refreshedLibrary = api
          .getLibrary()
          .then((res) => {
            dispatch(libraryActions.hydrate(res));
            return res;
          })
          .catch(() => null);

        /* Chapter records for the dialog. The server emits the rich form
           on current builds; fall back to titles-only for older servers
           so the dialog still renders something useful. */
        const dialogChapters =
          result.chapters ??
          result.chapterTitles.map((title, i) => ({
            id: i + 1,
            title,
            slug: '',
            wordCount: 0,
            excluded: false,
          }));

        /* The server preserved excluded flags across the re-parse by
           best-effort (id then slug match). That's our starting point
           for the dialog. The user can toggle and we apply any deltas
           via the per-chapter exclude endpoint before navigating.
           Shared mutable box: the body's onChange writes here, the
           onPrimary closure reads it. */
        const initialExcludedSlugs = new Set<string>(
          dialogChapters.filter((c) => c.excluded).map((c) => c.slug || chapterSlug(c.id, c.title)),
        );
        const pendingBox: { current: Set<string> } = { current: new Set(initialExcludedSlugs) };

        const body = (
          <ReparseResultBody
            bookId={b.bookId}
            bookTitle={b.title}
            chapters={dialogChapters}
            initialExcludedSlugs={initialExcludedSlugs}
            onChangeExcludedSlugs={(s) => {
              pendingBox.current = s;
            }}
          />
        );

        showInfo({
          eyebrow: 'Re-parse',
          title: 'Manuscript re-parsed',
          body,
          primaryLabel: 'Analyse now',
          restructureBookId: b.bookId,
          onPrimary: async () => {
            /* Apply any deltas the user made vs the server's preserved
               set, then navigate. Fired in parallel so a handful of
               toggles complete in well under a second. Errors are
               logged but don't block navigation — the worst case is a
               chapter that should have been excluded gets analyzed and
               the user can re-toggle from the Generate view. */
            /* #3400 pass 7 — the deltas are keyed by chapter id, which a restructure
               of this book renumbers: skip them (toast) rather than land on the
               wrong chapters. The dialog's toggles are disabled for the same book. */
            if (!refuseIfEditsLocked(reduxStore.getState, dispatch, b.bookId)) {
              void applyExcludedDeltas(
                b.bookId,
                dialogChapters,
                initialExcludedSlugs,
                pendingBox.current,
              );
            }
            /* Await the background library rescan only at navigation time.
               In practice the user spends >300ms reading the dialog, so
               this is almost always already resolved by the time they
               click. Falls back to the original card if the rescan is
               still racing or failed. */
            const res = await refreshedLibrary;
            const updatedBook = res?.authors
              .flatMap((a) => a.series.flatMap((s) => s.books))
              .find((book) => book.bookId === b.bookId && !book.idFromFolder);
            const target = updatedBook ?? b;
            dispatch(
              uiActions.openBook({
                id: target.bookId,
                status: 'analysing',
                manuscriptId: target.manuscriptId,
              }),
            );
          },
        });
      }}
      onStartNew={() => dispatch(uiActions.startNewBook())}
      onTrySample={async () => {
        let result;
        try {
          result = await api.loadSample('the-coalfall-commission');
        } catch (err) {
          showError("Couldn't load the sample", (err as Error).message, 'Sample');
          return;
        }
        const refreshed = await api.getLibrary().catch(() => null);
        if (refreshed) dispatch(libraryActions.hydrate(refreshed));
        const book = refreshed?.authors
          .flatMap((a) => a.series.flatMap((s) => s.books))
          .find((b) => b.bookId === result.bookId && !b.idFromFolder);
        if (book) {
          dispatch(
            uiActions.openBook({
              id: book.bookId,
              status: book.status,
              manuscriptId: book.manuscriptId,
            }),
          );
        }
      }}
      onImportPortable={async (file) => {
        /* Plan 75 — POST the bundle, refresh the library, surface a
           toast so the user sees confirmation when the import lands
           somewhere they weren't watching (e.g. the bottom of the
           grid). Errors surface via showError so they're dismissable. */
        let result;
        try {
          result = await api.importPortable(file);
        } catch (err) {
          showError(`Couldn't import "${file.name}"`, (err as Error).message, 'Import');
          return;
        }
        const refreshed = await api.getLibrary().catch(() => null);
        if (refreshed) dispatch(libraryActions.hydrate(refreshed));
        const importedBook = refreshed?.authors
          .flatMap((a) => a.series.flatMap((s) => s.books))
          .find((b) => b.bookId === result.bookId && !b.idFromFolder);
        const imported = importedBook ? `Imported: ${importedBook.title}` : 'Bundle imported';
        /* #6396 — say what did not come back. An answer without `restored`
           (an older server) reads as `complete`. */
        const missing =
          result.restored === 'no-cast'
            ? 'This backup has no cast, so voice choices and text corrections may be missing.'
            : result.restored === 'not-confirmed'
              ? "Its cast wasn't confirmed yet, so the book needs to be analysed again."
              : null;
        pushToast({
          kind: 'info',
          message: missing ? `${imported}. ${missing}` : imported,
          dedupeKey: 'portable-import-success',
        });
      }}
    />
  );
}

function UploadRoute() {
  useHydrateStage({ kind: 'upload' });
  const importCandidate = useAppSelector((s) => s.manuscript.importCandidate);
  return importCandidate ? <ConfirmMetadataView /> : <UploadView />;
}

function VoicesRoute() {
  useHydrateStage({ kind: 'voices' });
  const voices = useAppSelector((s) => s.voices.voices);
  const navigate = useNavigate();
  /* Clicking a voice card from the global Voices view navigates to the
     character's source-book cast view with `?profile=<charId>` set. The
     ReadyRoute parses the param into stage.openProfileId, Layout hydrates
     that book's cast from disk, and the ProfileDrawer pops out alongside
     the cast table — same affordance as the cast view's in-book panel. */
  return (
    <LibraryView
      library={voices}
      onOpenCharacter={(voice) => {
        if (!voice.bookId) return;
        navigate(`/books/${voice.bookId}/cast?profile=${encodeURIComponent(voice.id)}`);
      }}
    />
  );
}

function AccountRoute() {
  useHydrateStage({ kind: 'account' });
  return <AccountView />;
}

/* fs-18 — all-users Admin watch console (was the dev-only Worktrees route,
   plan 86). The view is shown to everyone; the git-worktree list inside it
   stays gated behind import.meta.env.DEV. */
function AdminRoute() {
  useHydrateStage({ kind: 'admin' });
  return <AdminView />;
}

/* fs-23 — In-app Model Manager, reached from the Admin view. */
function ModelManagerRoute() {
  const [searchParams] = useSearchParams();
  const endpointId = searchParams.get('endpoint') ?? undefined;
  const endpointField = searchParams.get('field') ?? undefined;
  useHydrateStage({ kind: 'model-manager', endpointId, endpointField });
  return <ModelManagerView />;
}

/* How often setup re-reads readiness while the voice engine is starting (#433). */
const SETUP_POLL_MS = 3_000;

/* fs-21 — first-run setup wizard. Fetches readiness on mount; Wave 2 adds
   re-fetch, guided/checklist mode, and onFinish navigation. */
export function SetupRoute() {
  useHydrateStage({ kind: 'setup' });
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const [readiness, setReadiness] = useState<Awaited<ReturnType<typeof api.getSetupReadiness>> | null>(null);

  const mounted = useRef(true);
  const reading = useRef(false);
  const readAgain = useRef(false);

  /* One read at a time. A request made during a read runs after it, so the
     answer to a finished fix action is never dropped. A failed read keeps the
     last answer; a read that gets no answer in time is a failed one. */
  const refetch = useCallback(async () => {
    if (reading.current) {
      readAgain.current = true;
      return;
    }
    reading.current = true;
    do {
      readAgain.current = false;
      try {
        const r = await api.getSetupReadiness(AbortSignal.timeout(POLL_TIMEOUT_MS));
        if (mounted.current) setReadiness(r);
      } catch {
        /* keep the last answer */
      }
    } while (readAgain.current && mounted.current);
    reading.current = false;
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refetch();
    return () => { mounted.current = false; };
  }, [refetch]);

  /* The voice engine finishes starting on its own, with no job to end (#433). */
  const sidecarCause = readiness?.blockers.sidecar.cause;
  const engineStarting =
    sidecarCause === 'unreachable-transient' ||
    sidecarCause === 'venv-updating' ||
    readiness?.blockers.tts.cause === 'cannot-confirm-engine';

  useEffect(() => {
    if (!engineStarting) return;
    const timer = setInterval(() => {
      if (!reading.current) void refetch();
    }, SETUP_POLL_MS);
    return () => clearInterval(timer);
  }, [engineStarting, refetch]);

  /* #6319 — Whisper's library can also be downloaded from the app-wide line. */
  const whisperLine =
    useOutletContext<LayoutContext | undefined>()?.ttsLifecycle?.sidecarHealth?.whisperGpu?.status;
  useEffect(() => {
    if (whisperLine === 'installed') void refetch();
  }, [whisperLine, refetch]);

  const mode: 'guided' | 'checklist' = readiness?.completedAt ? 'checklist' : 'guided';

  const onFinish = async () => {
    try {
      const result = await api.completeSetup();
      // Update the corruption banner state from the response
      dispatch(accountActions.setCorruptSettingsFile(result.corruptSettingsFile));
    } catch {
      /* non-fatal */
    }
    navigate('/');
  };

  const onTryDemoBook = async () => {
    try {
      const result = await api.loadSample('the-coalfall-commission');
      const refreshed = await api.getLibrary().catch(() => null);
      if (refreshed) dispatch(libraryActions.hydrate(refreshed));
      const book = refreshed?.authors.flatMap((a) => a.series.flatMap((s) => s.books)).find((b) => b.bookId === result.bookId && !b.idFromFolder);
      if (book) dispatch(uiActions.openBook({ id: book.bookId, status: book.status, manuscriptId: book.manuscriptId }));
    } catch { /* non-fatal */ }
  };

  return <SetupView readiness={readiness} mode={mode} onRefetch={refetch} onFinish={onFinish} onTryDemoBook={onTryDemoBook} />;
}

/* Wave 3 — /about brand page, reached from the Admin view. */
function AboutRoute() {
  useHydrateStage({ kind: 'about' });
  return <AboutView />;
}

/* Advanced configuration — reached from Admin and Account views.
   #3084 F7 — `?focus=<knob key>` deep-links one row (the run-error panel's
   and the reasoning-overflow toast's "How to fix" list both point here),
   mirroring HelpRoute's `?code=` handling below. Exported so
   src/routes/index.test.tsx can mount it directly. */
export function AdvancedRoute() {
  const [searchParams] = useSearchParams();
  const focusKey = searchParams.get('focus') ?? undefined;
  const reasoningEngine = searchParams.get('reasoningEngine');
  const reasoningModel = searchParams.get('reasoningModel');
  /* An unrecognised engine or a partial pair yields no reasoningFocus, never a
     malformed object. */
  const reasoningFocus: { engine: 'gemini' | 'ollama'; model: string } | undefined =
    (reasoningEngine === 'gemini' || reasoningEngine === 'ollama') && reasoningModel
      ? { engine: reasoningEngine, model: reasoningModel }
      : undefined;
  useHydrateStage({ kind: 'advanced', focusKey, reasoningFocus });
  return <AdvancedView />;
}

/* fe-37 — in-app release-notes history, reached from /about + Account. */
function ReleaseNotesRoute() {
  useHydrateStage({ kind: 'release-notes' });
  return <ReleaseNotesView />;
}

/* fs-16 — #/stats listening-stats dashboard */
function StatsRoute() {
  useHydrateStage({ kind: 'stats' });
  return <StatsView />;
}

/* fe-29 — offline help / troubleshooting, reached from the top-bar "?" +
   Account; deep-linked per failure code via ?code=. */
function HelpRoute() {
  const [searchParams] = useSearchParams();
  const focusCode = searchParams.get('code') ?? undefined;
  useHydrateStage({ kind: 'help', focusCode });
  return <HelpView />;
}

export function ChangelogRoute() {
  useHydrateStage({ kind: 'changelog' });
  const dispatch = useAppDispatch();
  const events = useAppSelector((s) => s.changeLog.workspaceEvents);
  const nextCursor = useAppSelector((s) => s.changeLog.workspaceNextCursor);
  const totalCount = useAppSelector((s) => s.changeLog.workspaceTotalCount);
  const categoryCounts = useAppSelector((s) => s.changeLog.workspaceCategoryCounts);
  const [loadingMore, setLoadingMore] = useState(false);

  /* The workspace endpoint fans out across every book's
     .audiobook/change-log.json and tags each event with bookId/bookTitle.
     First page is fetched on mount; further pages land via the
     IntersectionObserver in ChangeLogView when the user scrolls within
     reach of the tail. */
  useEffect(() => {
    let cancelled = false;
    api
      .getWorkspaceChangelog()
      .then((res) => {
        if (!cancelled) dispatch(changeLogActions.hydrateWorkspaceFirstPage(res));
      })
      .catch((err) => {
        console.error('[changelog] workspace fetch failed', err);
      });
    return () => {
      cancelled = true;
    };
  }, [dispatch]);

  /* Fetch the next page when the view's sentinel intersects the viewport.
     The loadingMore guard keeps a sub-200px scroll from firing two
     overlapping requests for the same cursor. */
  const loadMore = useMemo(
    () => () => {
      if (!nextCursor || loadingMore) return;
      setLoadingMore(true);
      api
        .getWorkspaceChangelog({ before: nextCursor })
        .then((res) => dispatch(changeLogActions.appendWorkspacePage(res)))
        .catch((err) => console.error('[changelog] workspace page fetch failed', err))
        .finally(() => setLoadingMore(false));
    },
    [dispatch, nextCursor, loadingMore],
  );

  return (
    <ChangeLogView
      events={events}
      totalCount={totalCount}
      categoryCounts={categoryCounts}
      onLoadMore={loadMore}
      hasMore={nextCursor != null}
      loadingMore={loadingMore}
    />
  );
}

export function AnalysingRoute() {
  const { bookId = '' } = useParams<{ bookId: string }>();
  useHydrateStage({ kind: 'analysing', bookId, manuscriptId: null });

  const dispatch = useAppDispatch();
  const reduxStore = useStore<RootState>();
  const stage = useAppSelector((s) => s.ui.stage);
  const manuscript = useAppSelector((s) => s.manuscript);
  const library = useAppSelector((s) => s.library);
  const ui = useAppSelector((s) => s.ui);
  const activeBook = library.books.find((b) => b.bookId === bookId);
  const heldBookId = useAppSelector(selectHeldBookId);
  const { loadedBookId, loadedManuscriptId } = useAppSelector(selectLoadedBook);
  /* #3435 — title and word count come from the slice only while it holds this
     book; mid-switch it still holds the previous one. After a reload they are
     the restored fields (#3519). */
  const ownManuscript =
    heldBookId === bookId ||
    /* A fresh upload names no book (uploadComplete) until its read lands; the
       stage names the upload's own book and manuscript id. */
    (heldBookId == null &&
      stage.kind === 'analysing' &&
      stage.bookId === bookId &&
      stage.manuscriptId != null &&
      stage.manuscriptId === loadedManuscriptId);
  /* Stage.manuscriptId is set when the user goes through Upload → Analyse, but
     it's null on page refresh, deep links, or confirm→reanalyse — none of
     those carry the id through ui.stage. Layout's book-state hydration always
     repopulates the held manuscript id from disk, so prefer that (and fall
     back to the library entry until that read lands, a page reload included:
     the restored id is not used, #3519).
     #3435 (PR #3505 review pass 4) — each source counts only when it names
     THIS route's book. On a direct A -> B switch the stage still names A for a
     render and the slices hold A until B's read lands; read unchecked, B's view
     adopted A's running run and POSTed it. A fresh upload names no held book
     until its read lands, and the stage, which names the upload's own book,
     covers it. */
  const manuscriptId =
    stage.kind === 'analysing'
      ? ((stage.bookId === bookId ? stage.manuscriptId : null) ??
        (loadedBookId === bookId ? loadedManuscriptId : null) ??
        activeBook?.manuscriptId ??
        null)
      : null;

  return (
    <AnalysingView
      /* #3435 — failed rows, refusal text and banners are view state; a direct
         A -> B switch reuses this element, so key it by book. */
      key={bookId}
      manuscriptId={manuscriptId}
      bookId={bookId || null}
      title={(ownManuscript ? manuscript.title : null) || activeBook?.title || null}
      wordCount={ownManuscript ? manuscript.wordCount : undefined}
      model={ui.selectedModel ?? undefined}
      onComplete={(payload) => {
        /* #3435 (PR #3505 review pass 4) — load the result only into slices
           that hold this book (store/open-book.ts). The stage names the book
           before its read lands, so on a quick return the slices can still
           hold another one; loading into them would mix the two books and
           stamp this book's id on the other's manuscript, so the layout would
           never read this one. Skipped, the slices keep the other book's id
           and the layout reads this one from disk on the way to Confirm. */
        if (selectIsOpenBook(reduxStore.getState(), payload)) {
          dispatch(castActions.hydrateFromAnalysis(payload, { bookId: payload.bookId }));
          /* hydrateFromAnalysis atomically pins the chapters slice to
             payload.bookId via its currentBookId reducer field, so the
             cross-book tick guard in applyGenerationTick has a truthful
             frame the instant chapter rows land. */
          dispatch(chaptersActions.hydrateFromAnalysis(payload));
          dispatch(manuscriptActions.hydrateFromAnalysis(payload));
        }
        dispatch(uiActions.analysisComplete({ bookId: payload.bookId }));
        /* NOTE: designed voices the carryover restored into cast.json but the
           analysis payload omits are re-read on the confirm screen itself
           (ConfirmRoute's getBookState effect) — the layout's hydration is
           skipped on this transition once the SSE stream filled the slice. */
      }}
    />
  );
}

/* The cast/chapters/manuscript slices hold ONE book. Until they name the route's
   book (its read has landed), they still hold the previous one, and a failed read
   leaves them so; show this instead of that book's rows under this URL (A120 run
   2, F6). `notFound` is a read that answered "no such book": it will not arrive. */
/* Did the server answer "no such book" for this route's book? Layout's own read
   answers `null` without stamping an identity when the slices hold none, so a
   Ready route would wait for it forever. One bounded read while `enabled`; the
   id that answered is stored, so the flag never outlives its book. */
function useBookNotFound(bookId: string, enabled: boolean): boolean {
  const [answeredNullFor, setAnsweredNullFor] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || !bookId) return;
    const life = new AbortController();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    readWithRetry((signal) => api.getBookState(bookId, signal), life.signal, timers)
      .then((res) => {
        if (res === null && !life.signal.aborted) setAnsweredNullFor(bookId);
      })
      .catch(() => {
        /* a failing read is Layout's retry notice to report; keep loading */
      });
    return () => {
      life.abort();
      timers.forEach(clearTimeout);
    };
  }, [bookId, enabled]);
  return answeredNullFor === bookId;
}

/* `listed`: the library lists this book, so a 404 is not "gone" — the server also
   404s a "Not set up" or unreadable row, which has no state to open. */
function BookNotLoaded({ notFound = false, listed = false }: { notFound?: boolean; listed?: boolean }) {
  const navigate = useNavigate();
  const inUse = useOutletContext<LayoutContext | undefined>()?.bookInUse;
  if (notFound) {
    return (
      <div role="alert" className="p-10 text-center text-sm text-ink/70 space-y-3">
        <p>
          {listed
            ? "We couldn't open this book."
            : "We couldn't find this book. It may have been renamed or deleted."}
        </p>
        <button
          type="button"
          onClick={() => navigate('/')}
          className="px-4 py-2 rounded-full bg-ink text-canvas text-sm font-medium min-h-[44px] fine-pointer:min-h-0"
        >
          Back to the library
        </button>
      </div>
    );
  }
  /* #6919 -- Layout shows why, above. */
  if (inUse) return null;
  return (
    <div role="status" className="p-10 text-center text-sm text-ink/60">
      Loading this book…
    </div>
  );
}

export function ConfirmRoute() {
  const { bookId = '' } = useParams<{ bookId: string }>();
  const [searchParams] = useSearchParams();
  const openProfileId = searchParams.get('profile');
  useHydrateStage({ kind: 'confirm', bookId, openProfileId });

  const dispatch = useAppDispatch();
  const routeStore = useStore<RootState>();
  const [notFoundFor, setNotFoundFor] = useState<string | null>(null);
  const notFound = notFoundFor === bookId;
  const listed = useAppSelector((s) => s.library.books.some((b) => b.bookId === bookId));
  const characters = useAppSelector((s) => s.cast.characters);
  const voices = useAppSelector((s) => s.voices.voices);
  const manuscript = useAppSelector((s) => s.manuscript);
  const heldBookId = useAppSelector(selectHeldBookId);
  /* Plan 291 (#4031), item 12 — the book's cast gate, and the book whose entry
     read has run (so a gate that rises and drops again reads nothing twice). */
  const castReadOnly = useAppSelector((s) => (bookId ? selectCastReadOnly(s, bookId) : false));
  const entryReadDone = useRef<string | null>(null);
  /* Re-analyse fires a fresh local-analyzer pass; guard it the same way
     book imports do so it can't evict TTS mid-chapter. Gemini/Gemma
     engines pass through unguarded. */
  const { guard, modal: guardModal } = useLocalAnalyzerGuard();

  /* Authoritative cast re-read on confirm entry. The analysis-complete payload
     carries the freshly-detected roster but OMITS designed voices the
     reparse/replace carryover (srv-13) restored into cast.json, and the
     layout's hydration is skipped here once the analysing SSE stream populated
     the slice — so the confirm screen would render "No voice designed yet" for
     a character whose designed voice is safe on disk. Re-reading the merged
     cast.json on entry (the same path that already works on a manual reload)
     surfaces those voices. Runs once per book.
     #3916 (owner decision, 2026-10-30) — the read follows the rule that a book
     read is not issued while one of its saves is queued or in flight (#3395
     S3): each read sends and waits for queued saves first, bounded at 15 s (on
     expiry it reads anyway: a stalled save must not mean no read at all, and
     castWrittenSince below still refuses to hydrate over a cast save in
     flight). The retry of an EXPIRED read (#3967, inside readWithRetry) does
     not flush again; it keeps the stamp its first attempt took, which only
     makes castWrittenSince more cautious, so a save made while it was out
     still stops it from overwriting. It is stamped with beginFullRead;
     if a cast save could post-date what it read (castWrittenSince) it does NOT
     put that older cast over the slice, it reads again — at most 3 reads that
     ANSWER (an expired attempt is retried and does not count) — and after the
     last one it keeps the slice as it is.
     #3967 — each attempt is bounded (15 s, growing on later attempts), an
     expired read is retried on the hydrate's schedule until it lands, and it
     is aborted when the route is left, so re-entering Confirm never piles up
     open reads.
     Plan 291 (#4031), item 12 — Confirm shares the cast gate. While the book's
     cast is read-only (an analysis era is latched, which every analysis apply
     does) this effect issues the busy-gated re-hydrate instead of reading. The
     read below is owed for the visit (analysis gaps, designed voices) and runs
     exactly once, whenever the gate drops while the route is mounted: at once
     if it was never up, otherwise after the gate's own re-hydrate released it
     (which may be long after: a live stream, or busy still listing the run,
     keeps the gate up). A read cut short by the gate rising again is owed
     again. A read the gate's clear has overtaken (castEraClearedSince)
     hydrates nothing: like one a cast save overtook, it reads again. */
  useEffect(() => {
    if (!bookId) return;
    if (entryReadDone.current === bookId) return;
    if (castReadOnly) {
      void dispatch(rehydrateCastAfterAnalysis(bookId));
      return;
    }
    let cancelled = false;
    const life = new AbortController();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const attempt = (n: number): void => {
      const writes = dispatch(flushBookPersistence(bookId)) as unknown;
      const ready =
        writes instanceof Promise
          ? within(writes, BOOK_READ_TIMEOUT_MS, timers).catch(() => undefined)
          : Promise.resolve();
      ready
        .then(() => {
          if (cancelled) return undefined;
          const readSeq = dispatch(beginFullRead(bookId)) as unknown as number;
          return readWithRetry((signal) => api.getBookState(bookId, signal), life.signal, timers).then((res) => {
            if (cancelled) return;
            const done = () => {
              entryReadDone.current = bookId;
            };
            /* #3435 — the same skipped hydrate left the Generate view's analysis
               gaps as they were before the run; take them from the server (a main
               result can still carry a flagged chapter, decision B). */
            /* Both writes below are guarded by the slices holding THIS book:
               the gaps replace the chapters slice's map wholesale. */
            if (res && selectHoldsBook(routeStore.getState(), bookId)) {
              dispatch(
                chaptersActions.setAnalysisGapsFromBookState({ chapters: res.state.chapters, analysis: res.analysis }),
              );
            }
            /* A read that answered "no such book" will never arrive. */
            if (!res) setNotFoundFor(bookId);
            /* Hydrate only while the slices hold THIS book: otherwise this roster
               would sit under another book's manuscript and its next edit would be
               PUT into that book. Layout's full read hydrates the cast anyway. */
            if (
              res?.cast?.characters &&
              res.cast.characters.length > 0 &&
              selectHoldsBook(routeStore.getState(), bookId)
            ) {
              if (
                (dispatch(castWrittenSince(bookId, readSeq) as never) as unknown) === true ||
                (dispatch(castEraClearedSince(bookId, readSeq) as never) as unknown) === true
              ) {
                if (n < 2) attempt(n + 1);
                else done();
                return;
              }
              /* hydrate, not an edit: setCharacters is persisted and would echo
                 this disk snapshot straight back as a cast.json PUT (#3376). */
              dispatch(castActions.hydrateCharacters(res.cast.characters));
            }
            done();
          });
        })
        .catch(() => {
          /* non-fatal — fall back to whatever the slice already holds */
        });
    };
    attempt(0);
    return () => {
      cancelled = true;
      life.abort();
      timers.forEach(clearTimeout);
    };
  }, [bookId, dispatch, castReadOnly, routeStore]);

  /* #3519 — after a reload the view renders from the restored fields, inert
     under Layout's edit gate until the read lands. */
  if (heldBookId !== bookId || notFound) return <BookNotLoaded notFound={notFound} listed={listed} />;

  return (
    <>
      <ConfirmCastView
        characters={characters}
        library={voices}
        title={manuscript.title}
        onOpenProfile={(id) => dispatch(uiActions.setOpenProfileId(id))}
        onOverrideLibrary={async ({ sourceCharacterId, targetBookId, targetCharacterId }) => {
          /* Binds sourceBookId from the route's bookId — the view doesn't
           need to know about the source side beyond per-character ids.
           Server returns the merged record for both sides; we patch the
           source-side record into redux so the confirm card immediately
           reflects the unioned attributes / aliases / longer description
           the user just opted into. The target-side change lives on disk
           in the matched book's cast.json; we don't carry the rest of
           the workspace's cast state in this slice, so no client-side
           dispatch is needed for it — the next time that book opens it
           will hydrate from the updated file. */
          let res;
          try {
            res = await api.overrideLibraryCast({
              sourceBookId: bookId,
              sourceCharacterId,
              targetBookId,
              targetCharacterId,
            });
          } catch (err) {
            /* #4564 (owner decision, PR #4862 pass 1) — a book started analysing after the
               screen loaded, so the server refused the sync. Say so by name (the server's
               sentence says "this book", wrong when the busy one is the library book) and
               rethrow: the view still logs it and confirms the cast. The 409 body carries the
               refusing book's id (this client may not know yet which one started). */
            if ((err as { code?: unknown } | null)?.code === 'book_busy') {
              const busyIsThisBook = (err as { bookId?: unknown }).bookId === bookId;
              const busyTitle = busyIsThisBook
                ? manuscript.title || THIS_BOOK_FALLBACK_TITLE
                : characters.find((c) => c.id === sourceCharacterId)?.matchedFrom?.bookTitle || targetBookId;
              dispatch(
                notificationsActions.pushToast({
                  kind: 'error',
                  message: librarySyncBusyToast(busyTitle),
                  dedupeKey: `library-sync-busy:${busyIsThisBook ? bookId : targetBookId}`,
                }),
              );
            }
            throw err;
          }
          if (res?.source && selectHoldsBook(routeStore.getState(), bookId)) {
            dispatch(castActions.updateCharacter(res.source, { routeBacked: true }));
          }
        }}
        onConfirm={() => {
          dispatch(uiActions.confirmCast());
          dispatch(
            changeLogActions.appendLogEvent(
              buildCastConfirmEvent({
                characterCount: characters.length,
                bookTitle: manuscript.title || undefined,
              }),
            ),
          );
        }}
        onReanalyse={() => {
          /* Drop chapter-id-bearing entries (regenerate, chapter_complete,
           chapter_failed, boundary_move) because the upcoming reparse
           reshuffles chapter ids. Cast/voice prefs survive — those are
           still meaningful after a reparse. */
          guard(() => {
            dispatch(changeLogActions.wipeBookShapeEvents());
            dispatch(uiActions.reanalyse());
          });
        }}
      />
      {guardModal}
    </>
  );
}

export function ReadyRoute() {
  const { bookId = '', view: rawView } = useParams<{ bookId: string; view: string }>();
  const [searchParams] = useSearchParams();
  const view: View = (VALID_VIEWS as string[]).includes(rawView ?? '') ? (rawView as View) : 'cast';
  const currentChapterId = parseChapterParam(searchParams.get('chapter'));
  const openProfileId = searchParams.get('profile');

  useHydrateStage({ kind: 'ready', bookId, view, currentChapterId, openProfileId });

  return <ReadyViewSwitch view={view} bookId={bookId} currentChapterId={currentChapterId} />;
}

/* Inner view switch for the ready stage. Kept as a small sub-component so
   the param-derivation effect runs ahead of the view's selectors. */
function ReadyViewSwitch({
  view,
  bookId,
  currentChapterId,
}: {
  view: View;
  bookId: string;
  currentChapterId: number | null;
}) {
  const dispatch = useAppDispatch();
  const readyStore = useStore<RootState>();
  const navigate = useNavigate();
  const { priorRoster, pushToast } = useOutletContext<LayoutContext>();
  /* Plan 89 C3 — shallow equality for the active book's `chapters` array;
     unchanged identity must not re-render the ReadyViewSwitch when an
     unrelated slice mutates (e.g. notifications, exports for another book). */
  const characters = useAppSelector((s) => s.cast.characters);
  const chapters = useAppSelectorShallow((s) => s.chapters.chapters);
  /* Plan 102 Should #5 — the Generate view's paused affordances (ETA clock
     freeze, "Paused" pill, stall suppression) now read the queue-global pause
     flag; chapters.paused was removed (the queue + dispatcher own scheduling). */
  const paused = useAppSelector((s) => s.queue.paused);
  /* Cast view shows drift indicators per character, scoped to the
     active book. The slice's `drift` is flat across books since the
     Drift Report became multi-book; filter to bookId here so a
     non-active book's events don't render badges on this book's cast. */
  const drift = useAppSelector((s) => selectDriftForBook(s, bookId));
  const manuscript = useAppSelector((s) => s.manuscript);
  const library = useAppSelector((s) => s.library);
  const voices = useAppSelector((s) => s.voices.voices);
  const ui = useAppSelector((s) => s.ui);
  const changeLogEvents = useAppSelector((s) => s.changeLog.events);

  const activeBook = library.books.find((b) => b.bookId === bookId);
  /* The slices hold ONE book (selectHeldBookId): while they still hold another
     the gate below shows a loading or not-found state, so by the time a view
     renders `manuscript.title` is this book's. After a reload the view renders
     from the restored fields, inert under Layout's edit gate (#3519). */
  const holdsRouteBook = useAppSelector(selectHeldBookId) === bookId;
  const notFound = useBookNotFound(bookId, !holdsRouteBook);
  const projectTitle = manuscript.title || activeBook?.title || null;

  const setCharacters = (next: Character[] | ((prev: Character[]) => Character[])) =>
    dispatch(castActions.setCharacters(typeof next === 'function' ? next(characters) : next));

  /* The slices hold one book: never show the previous one's rows under this URL. */
  /* `notFound` sticks: Layout's own null branch stamps this book's identity on
     the slices (resetBookSlices), which would otherwise swap the alert for an
     empty view. The flag is keyed by id, so it dies with the book. */
  if (!holdsRouteBook || notFound) {
    return <BookNotLoaded notFound={notFound} listed={activeBook !== undefined} />;
  }

  switch (view) {
    case 'manuscript':
      return (
        <ManuscriptView
          characters={characters}
          chapters={chapters}
          currentChapterId={currentChapterId}
          setCurrentChapterId={(id) => dispatch(uiActions.setCurrentChapterId(id))}
          sentencesFromStore={manuscript.sentences}
          onOpenProfile={(id) => dispatch(uiActions.setOpenProfileId(id))}
          onStartGenerating={() => {
            dispatch(uiActions.changeView('generate'));
            /* P3 — Qwen books prompt for the voice-model tier before starting;
               non-Qwen books start immediately. */
            dispatch(startGenerationFlow());
          }}
          priorRoster={priorRoster}
          onAddFromSeriesRoster={async (entry) => {
            try {
              const res = await api.addFromSeriesRoster({
                bookId,
                targetBookId: entry.bookId,
                targetCharacterId: entry.id,
              });
              /* #3519 — the new row, and the line reassignment the picker makes with the
                 returned id, only while the slices still hold this book ('' = none). */
              if (!selectHoldsBook(readyStore.getState(), bookId)) return '';
              dispatch(castActions.addCharacter(res.character));
              return res.character.id;
            } catch (err) {
              /* R57 — refused while an analysis runs (R55): the read-only path. */
              if (!dispatch(handleCastIdentityBusy(bookId, err))) {
                pushToast({
                  kind: 'error',
                  message: `Couldn't add ${entry.name}: ${err instanceof Error ? err.message : 'unknown error'}`,
                  dedupeKey: 'add-from-roster',
                });
              }
              throw err;
            }
          }}
        />
      );
    case 'cast':
      return (
        <CastView
          characters={characters}
          setCharacters={setCharacters}
          library={voices}
          sentences={manuscript.sentences}
          title={projectTitle}
          bookLanguage={activeBook?.language ?? 'en'}
          eligibleTtsEngines={activeBook?.eligibleTtsEngines}
          onOpenProfile={(id) => dispatch(uiActions.setOpenProfileId(id))}
          onShowMatchDetail={(id) => dispatch(uiActions.setMatchDetailFor(id))}
          driftEvents={drift}
          onShowDrift={(characterId) =>
            dispatch(
              characterId
                ? uiActions.openDriftReportForCharacter(characterId)
                : uiActions.setShowDriftReport(true),
            )
          }
          onContinueToManuscript={() => dispatch(uiActions.changeView('manuscript'))}
        />
      );
    case 'library':
      /* Clicking a voice card opens the profile drawer for the linked
         character. If the voice belongs to the currently-open book we open
         the drawer in place (cast slice already carries those characters);
         otherwise we navigate to the source book's cast view so the drawer
         can render against that book's hydrated cast. */
      return (
        <LibraryView
          library={voices}
          onOpenCharacter={(voice) => {
            if (voice.bookId === bookId) {
              dispatch(uiActions.setOpenProfileId(voice.id));
            } else if (voice.bookId) {
              navigate(`/books/${voice.bookId}/cast?profile=${encodeURIComponent(voice.id)}`);
            }
          }}
        />
      );
    case 'generate':
      return (
        <GenerationView
          /* #3435 — in-flight subset rows live in the view's own state; a
             direct A -> B switch reuses this element, so key it by book. */
          key={bookId}
          chapters={chapters}
          characters={characters}
          paused={paused}
          title={projectTitle}
          bookId={bookId}
          modelKey={ui.ttsModelKey}
          onRegenerate={(ch) => dispatch(uiActions.setRegenChapter(ch))}
          onRegenerateBook={() => {
            /* Whole-book regenerate: chapter 1 + scope='forward' covers
               every chapter while reusing the per-chapter modal. The scope
               override is cleared by setRegenChapter(null) on close. */
            /* #3919 — anchor on the first INCLUDED chapter: an excluded one
               never renders, so "Just this chapter" would be a no-op. */
            const anchor = chapters.find((ch) => !ch.excluded);
            if (!anchor) return;
            dispatch(uiActions.setRegenInitialScope('forward'));
            dispatch(uiActions.setRegenChapter(anchor));
          }}
          onRegenerateCharacterInChapter={(charId, chapterId) =>
            dispatch(
              uiActions.setRegenCharacterCtx({ characterId: charId, defaultChapterId: chapterId }),
            )
          }
          onPreview={(id) => dispatch(uiActions.setCurrentTrack(id))}
        />
      );
    case 'listen':
      return <ListenRoute bookId={bookId} />;
    case 'log':
      return <ChangeLogView events={changeLogEvents} title={projectTitle} />;
    case 'restructure':
      return <RestructureView bookId={bookId} />;
  }
}

/* Listen view wrapper. Lives outside ReadyViewSwitch so the bookMeta /
   library selectors only fire while the user is actually on the listen
   route — and so the per-view component co-locates with its own state
   selectors instead of bloating the parent. */
function ListenRoute({ bookId }: { bookId: string }) {
  const dispatch = useAppDispatch();
  /* Repopulate the export queue rail from the server on mount / book
     change so a reload mid-export resumes — the poll middleware then
     advances any non-terminal rows to completion. */
  useEffect(() => {
    void dispatch(hydrateBookExports(bookId));
  }, [dispatch, bookId]);
  const { openFixCharacterAudio, pushToast } = useOutletContext<LayoutContext>();
  const chapters = useAppSelector((s) => s.chapters.chapters);
  const characters = useAppSelector((s) => s.cast.characters);
  const voices = useAppSelector((s) => s.voices.voices);
  const currentTrack = useAppSelector((s) => s.ui.currentTrack);
  const bookMeta = useAppSelector((s) => selectEffectiveMeta(s, bookId));
  const isDirty = useAppSelector(selectIsDirty);
  const coverGradient = useAppSelector(
    (s) => s.library.books.find((b) => b.bookId === bookId)?.coverGradient ?? null,
  );
  const coverImageUrl = useAppSelector(
    (s) => s.library.books.find((b) => b.bookId === bookId)?.coverImageUrl ?? null,
  );
  const coverFraming = useAppSelector(
    (s) => s.library.books.find((b) => b.bookId === bookId)?.coverFraming,
  );
  const coverSource = useAppSelector(
    (s) => s.library.books.find((b) => b.bookId === bookId)?.coverSource ?? null,
  );
  return (
    <ListenView
      bookId={bookId}
      chapters={chapters}
      characters={characters}
      library={voices}
      currentTrack={currentTrack}
      setCurrentTrack={(t) => dispatch(uiActions.setCurrentTrack(t))}
      onRegenerate={(ch) => dispatch(uiActions.setRegenChapter(ch))}
      onFixLine={async (marker) => {
        /* fs-26 — resolve the re-record marker's playhead to the chapter audio
           segment it sits in, then open the Fix-audio modal pre-scoped to that
           single character + segment. */
        const chapter = chapters.find((c) => c.id === marker.chapterId);
        const audio = await api
          .getChapterAudio({ bookId, chapterId: marker.chapterId, duration: chapter?.duration })
          .catch(() => null);
        const resolved = audio ? resolveSegmentForSec(marker.sec, audio.segments) : null;
        if (!resolved) {
          pushToast({
            kind: 'warn',
            message: 'No line found at this marker — try a marker on a spoken line.',
            dedupeKey: `fix-line-${marker.id}`,
          });
          return;
        }
        openFixCharacterAudio({
          characterId: resolved.characterId,
          preScoped: {
            mode: 'rerecord',
            chapterId: marker.chapterId,
            segmentIndices: [resolved.segmentIndex],
          },
        });
      }}
      bookMeta={bookMeta}
      bookCoverGradient={coverGradient}
      bookCoverImageUrl={coverImageUrl}
      bookCoverFraming={coverFraming}
      bookCoverSource={coverSource}
      onCoverChanged={async () => {
        /* Refresh the library so the Listen view picks up the new
           coverImageUrl via the slice selector above. */
        const res = await api.getLibrary().catch(() => null);
        if (res) dispatch(libraryActions.hydrate(res));
      }}
      onEditMetaField={(field, value) => dispatch(bookMetaActions.setDraftField({ field, value }))}
      onCommitMeta={() => dispatch(bookMetaActions.commitDraft({ bookId }))}
      onCancelMeta={() => dispatch(bookMetaActions.cancelDraft())}
      isMetaDirty={isDirty}
    />
  );
}

interface ReparseDialogChapter {
  id: number;
  title: string;
  slug: string;
  wordCount: number;
  excluded: boolean;
}

/* Body shown inside the re-parse result dialog. Lives outside its parent's
   stale-closure scope so the model picker reads live redux state — the
   user's choice here lands in ui.selectedModel and the analysing view
   picks it up when "Analyse now" routes there.

   The chapter list is interactive: pre-tick rows the server preserved as
   excluded, layer the front/back-matter heuristic on top, let the user
   override per row. The parent owns the final set via a mutable callback
   (onChangeExcludedSlugs) so the dialog's onPrimary can apply deltas
   without coupling to dialog state. */
function ReparseResultBody({
  bookId,
  bookTitle,
  chapters,
  initialExcludedSlugs,
  onChangeExcludedSlugs,
}: {
  bookId: string;
  bookTitle: string;
  chapters: ReparseDialogChapter[];
  initialExcludedSlugs: Set<string>;
  onChangeExcludedSlugs: (s: Set<string>) => void;
}): ReactNode {
  const dispatch = useAppDispatch();
  const restructuring = useAppSelector((s) => selectBookEditsLocked(s, bookId));
  const selectedModel = useAppSelector((s) => displayRunModel(s.ui.selectedModel, s.account));
  /* Dynamic curated ∪ live-Ollama-tag union for the "Analyse with" picker, so
     a pulled-but-uncurated tag is selectable. Populated by fetchAnalyzerModels
     on mount; empty (offline) falls back to the curated catalog. */
  const localAnalyzerModels = useAppSelector((s) => s.account.localAnalyzerModels);
  const analyzerCatalog = useAppSelector((s) => s.account.analyzerCatalog ?? null);
  const analyzerEndpoints = useAppSelector((s) => s.account.analyzerEndpoints);
  const modelGroups = buildAnalyzerPickerGroups({ localTags: localAnalyzerModels, catalog: analyzerCatalog, endpoints: analyzerEndpoints ?? [] });
  useEffect(() => {
    void dispatch(fetchAnalyzerModels());
  }, [dispatch]);
  /* Combine the server-preserved excluded set with auto-suggestions
     against the *new* chapter list. The heuristic only adds (never
     removes) — if the server preserved Chapter 1 as excluded but the
     heuristic doesn't think Chapter 1 is front-matter, we still respect
     the preservation. Computed once on mount; "Reset suggestions" snaps
     back to this combined baseline. */
  const suggestedExcludedSlugs = useMemo(() => {
    const out = new Set(initialExcludedSlugs);
    for (const ch of chapters) {
      const slug = ch.slug || chapterSlug(ch.id, ch.title);
      /* seam 3b: isLikelyFrontMatterTitle moved server-side; the import confirm
         view reads the server-computed flag. Here (reparse dialog) the server
         doesn't return the flag, so we fall back to the word-count gate only
         (language-agnostic; the title regex was English-only anyway). */
      if (ch.wordCount > 0 && ch.wordCount <= FRONT_MATTER_WORD_THRESHOLD) out.add(slug);
    }
    return out;
  }, [chapters, initialExcludedSlugs]);

  const [excludedSlugs, setExcludedSlugs] = useState<Set<string>>(suggestedExcludedSlugs);
  const [showChapterList, setShowChapterList] = useState<boolean>(false);

  /* Mirror local state into the parent's box so the onPrimary closure
     sees the latest selection without re-rendering. */
  useEffect(() => {
    onChangeExcludedSlugs(excludedSlugs);
  }, [excludedSlugs, onChangeExcludedSlugs]);

  return (
    <div className="space-y-3">
      <p>
        <span className="font-semibold text-ink">{chapters.length}</span> chapter
        {chapters.length === 1 ? '' : 's'} detected in{' '}
        <span className="font-semibold text-ink">{bookTitle}</span>.
      </p>

      <ChapterExclusionList
        chapters={chapters}
        excludedSlugs={excludedSlugs}
        onToggle={(slug, include) => {
          setExcludedSlugs((prev) => {
            const next = new Set(prev);
            if (include) next.delete(slug);
            else next.add(slug);
            return next;
          });
        }}
        onSelectAll={() => setExcludedSlugs(new Set())}
        onResetSuggestions={() => setExcludedSlugs(new Set(suggestedExcludedSlugs))}
        expanded={showChapterList}
        onToggleExpanded={() => setShowChapterList((v) => !v)}
        disabled={restructuring}
        heading="Chapters to analyze"
      />
      {restructuring && <p className="text-xs text-ink/60">{RESTRUCTURING_REASON}</p>}

      <label className="flex items-center justify-between gap-3 rounded-2xl bg-canvas border border-ink/10 px-3 py-2.5">
        <span className="text-sm font-medium text-ink">Analyse with</span>
        <select
          value={selectedModel}
          onChange={(e) => dispatch(uiActions.setSelectedModel(e.target.value))}
          className="px-3 py-1.5 rounded-full border border-ink/15 bg-white text-xs font-medium text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
        >
          {!optionsIncludeModel(modelGroups, selectedModel) && (
            <option value={selectedModel}>{modelLabel(selectedModel, analyzerCatalog)}</option>
          )}
          {modelGroups.map((g) => (
            <optgroup key={`${g.kind}:${g.id}`} label={g.label}>
              {g.models.map((m) => (
                <option key={m.id} value={m.id} title={m.hint}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>

      <AnalyzerModelOverrideBadge />

      <p className="text-ink/60 text-xs">
        Cast and analysis cache were cleared. Hit "Analyse now" to run character detection +
        sentence attribution against the new chapter list. You can still switch models on the
        analysing screen if the run goes sideways.
      </p>
    </div>
  );
}

/* Fire setChapterExcluded for every chapter whose include/exclude state
   differs between the server's preserved set and the user's final
   choice. Runs in parallel — typical bookkeeping is a handful of
   toggles. Errors are logged but don't propagate; the worst case is a
   chapter that should have been excluded slips into analysis, and the
   user can re-toggle from the Generate view. */
async function applyExcludedDeltas(
  bookId: string,
  chapters: ReparseDialogChapter[],
  initialSlugs: Set<string>,
  finalSlugs: Set<string>,
): Promise<void> {
  const slugToId = new Map<string, number>();
  for (const c of chapters) {
    const slug = c.slug || chapterSlug(c.id, c.title);
    slugToId.set(slug, c.id);
  }
  const calls: Array<Promise<unknown>> = [];
  /* Newly excluded — slugs in final but not in initial. */
  for (const slug of finalSlugs) {
    if (initialSlugs.has(slug)) continue;
    const id = slugToId.get(slug);
    if (id == null) continue;
    calls.push(
      api.setChapterExcluded(bookId, id, true).catch((err) => {
        console.error('[reparse] failed to exclude chapter', id, err);
      }),
    );
  }
  /* Newly included — slugs in initial but not in final. */
  for (const slug of initialSlugs) {
    if (finalSlugs.has(slug)) continue;
    const id = slugToId.get(slug);
    if (id == null) continue;
    calls.push(
      api.setChapterExcluded(bookId, id, false).catch((err) => {
        console.error('[reparse] failed to include chapter', id, err);
      }),
    );
  }
  await Promise.all(calls);
}

/* Catch-all → redirect home. Replaces parseHash's fallback to { kind: 'books' }. */
function NotFound() {
  return <Navigate to="/" replace />;
}

const noteHistoryEntry = countHistoryEntries();

export const router = createHashRouter([
  { path: '/pair', element: <PairShell /> },
  {
    path: '/',
    /* #6866 — the merge cover sits beside Layout so it covers every view it renders. */
    element: (
      <>
        <Layout />
        <MergeCover />
      </>
    ),
    children: [
      { index: true, element: <BooksRoute /> },
      { path: 'new', element: <UploadRoute /> },
      { path: 'voices', element: <VoicesRoute /> },
      { path: 'log', element: <ChangelogRoute /> },
      { path: 'account', element: <AccountRoute /> },
      { path: 'admin', element: <AdminRoute /> },
      /* Inbound alias for old dev bookmarks; stageToHash canonicalises to #/admin. */
      { path: 'worktrees', element: <AdminRoute /> },
      { path: 'models', element: <ModelManagerRoute /> },
      { path: 'setup', element: <SetupRoute /> },
      { path: 'about', element: <AboutRoute /> },
      { path: 'stats', element: <StatsRoute /> },
      { path: 'help', element: <HelpRoute /> },
      { path: 'advanced', element: <AdvancedRoute /> },
      { path: 'release-notes', element: <ReleaseNotesRoute /> },
      { path: 'books/:bookId/analysing', element: <AnalysingRoute /> },
      { path: 'books/:bookId/confirm', element: <ConfirmRoute /> },
      { path: 'books/:bookId/:view', element: <ReadyRoute /> },
      { path: '*', element: <NotFound /> },
    ],
  },
]);

noteHistoryEntry();
router.subscribe(noteHistoryEntry);
