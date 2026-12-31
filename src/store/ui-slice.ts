/* UI slice — stage modeled as a discriminated union; transitions are guarded.

   Transient overlays (regenChapter, currentTrack, etc.) stay flat
   at the slice top — they cut across stages and have their own lifecycles. */

import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { Stage, View, TtsModelKey, Revision } from '../lib/types';
import type { Chapter } from '../lib/types';
import type { RegenScope } from '../modals/regenerate';
import { DEFAULT_TTS_MODEL, TTS_MODEL_OPTIONS } from '../lib/tts-models';
import { fetchAccountSettings, refreshAccountSettings, saveAccountSettings } from './account-slice';
import type { RootState } from './index';
import type { components as ApiComponents } from '../lib/api-types';

/* Plan 286 (OD29) — what finalize did with A/B review state (Task 7). */
type ReviewOutcome = ApiComponents['schemas']['ReviewOutcome'];

/** Plan 286 — which A/B player entry (if any) is open: a server-owned
    revision, or the client-only preview stub. Never routed by id or by a
    missing `origin` — only by `kind`. */
export type OpenRevision =
  | { kind: 'server'; revisionId: string; chapterId: number }
  | { kind: 'preview-stub' };

const READY_DEFAULTS = {
  currentChapterId: null as number | null,
  openProfileId: null as string | null,
};

export interface RegenCharacterCtx {
  characterId: string;
  defaultChapterId?: number;
}

/** Opt-in A/B preview for a profile-change regeneration. Set when the user
    picks "Preview first" in the CharacterRegenerateModal: the first affected
    chapter renders alone, the A/B player auto-opens on completion, and on
    Approve the `remainingChapterIds` fan out as straight chapter regens.
    Cleared on Approve / Reject. Transient — never persisted. */
export interface PreviewRegenCtx {
  characterId: string;
  previewChapterId: number;
  remainingChapterIds: number[];
  reason: string;
  note: string;
  /** Plan 286 — the book the preview belongs to, so a completion seen
      elsewhere can be told apart from one on the active book (OD28). */
  bookId: string;
  /** Plan 286 (OD30) — the client-only stub shown when the preview's
      render recorded no server entry. Lives only here, never in the
      revisions cache; routed by `ui.openRevision.kind === 'preview-stub'`. */
  stub?: Revision;
  /** Plan 286 (OD27/OD28) — set on EVERY completion of this preview's
      chapter (on its book or elsewhere), so a finished preview whose
      player was closed, never opened, or failed to build stays
      re-openable: arriving at `bookId` re-runs the open path (Task 24).
      `reviewOutcome` is finalize's answer (Task 7): 'none' and 'failed'
      open a stub, and 'recorded' opens the server entry or is dropped as
      resolved elsewhere when it is gone (OD29). `stubFallback` (OD23)
      says whether a 'recorded' completion whose refetch failed twice may
      still open a stub: true only when the completion was seen on its
      own book; false when it finished elsewhere, or once a server entry
      for the chapter has been seen (Task 21). `detailsPending` (#5034):
      the chapter ended `take_details_pending`, so the entry was never
      written (not "recorded, then resolved"): an empty refetch keeps the
      preview and looks again on the next arrival. `owedEntryId` is the
      entry the frame named (`revisionId`): `detailsPending` clears exactly
      when that entry is seen (on or off book, whichever read brings it),
      so OD29's drop applies to it afterwards, and it is the only entry
      the preview opens; an older undecided entry for the chapter is not
      the owed one. An older server sends no id: `detailsPending` then
      never clears and the preview is kept (owner ruling (b)). #5396: a
      `recorded` completion carries `owedEntryId` too (the entry it just
      recorded, no `detailsPending`), so rule 3 drops the preview only when
      that entry vanishes, not when an older open entry is swapped out. */
  completed?: { reviewOutcome?: ReviewOutcome; stubFallback: boolean; detailsPending?: boolean; owedEntryId?: string };
}

export interface UiState {
  stage: Stage;
  currentTrack: number | null;
  matchDetailFor: string | null;
  regenChapter: Chapter | null;
  /** Pre-selected scope for the chapter regenerate modal. Defaults to null so
      the modal falls back to its built-in default ('this'). Set to 'forward'
      when the user opens the modal from the post-generation header button so
      "this and all subsequent" — i.e. the whole book — is pre-selected. */
  regenInitialScope: RegenScope | null;
  regenCharacterCtx: RegenCharacterCtx | null;
  previewRegen: PreviewRegenCtx | null;
  /** Plan 286 — which A/B player entry is open, if any. Transient; never
      persisted (see UI_PERSIST_WHITELIST). */
  openRevision: OpenRevision | null;
  /** Plan 286 — true while an accept/reject op or an unrecorded-preview
      restore is in flight, so the player can disable its actions for the
      round trip. Dismiss does not set it. Transient. */
  revisionOpInFlight: boolean;
  /** #3400 — revision ops + unrecorded restores currently in flight;
      revisionOpInFlight is derived from it (> 0). Lives in the store, not a
      module counter, so it is per-store and cannot leak across stores/HMR. */
  revisionOpsInFlight: number;
  /** Session-only banner shown on the Cast view after a voice-edit Save
      reveals that one or more done chapters now hold audio that no longer
      matches the character's current voice/identity. Click "Regenerate
      now" dispatches the same chain the CharacterRegenerateModal does
      (regenerateCharacter + change-log + changeView('generate')) without
      the modal step — bypassing the 30s drift-poll wait. */
  staleAudio: {
    characterId: string;
    characterName: string;
    chapterIds: number[];
    /** #6857 — the voice she is rendered with was deleted from My voices. */
    lostVoice?: boolean;
    /** The book the slices held: the banner is shown only over it. */
    bookId?: string;
  } | null;
  /** Plan 55 — when truthy, the revision-history modal is mounted. The
      value carries `chapterId` (null = cross-chapter view) so the modal
      can scope its list. */
  revisionHistoryFor: { chapterId: number | null } | null;
  showDriftReport: boolean;
  /** When set, scopes the Voice Drift Detector modal to one character —
      pill clicks from a cast row open the modal with only that
      character's cards visible. null (the default) renders the full
      cross-character/cross-book list (top-banner entry path). The
      "Show all characters" affordance in the modal header clears this
      back to null without closing. */
  driftReportCharacterFilter: string | null;
  /** Voice Drift Detector scope (fixes the "375 chapters across 10 books"
      browser-hang report). 'book' (the default) shows only the active
      book's drift; 'series' expands to every book in the active book's
      series. Reset to 'book' whenever the modal closes so the next
      top-banner open doesn't silently start scoped to a stale series. */
  driftReportScope: 'book' | 'series';
  /** The per-run pick or the chosen account model; null when there is neither,
      and then a run sends no model (#5127). Show it via `displayRunModel`. */
  selectedModel: string | null;
  ttsModelKey: TtsModelKey;
  /** Whether the user has explicitly picked an analysis model this session.
      Until then, the slice tracks the account-level default and re-seeds
      from it when the account fetch lands. */
  selectedModelExplicit: boolean;
  /** Same as above for the TTS model selector. */
  ttsModelKeyExplicit: boolean;
  /** Plan 41 — device-local theme override, set via the top-bar
      quick toggle. `null` (the default) means "follow account
      default" — see `src/lib/use-theme.ts` for the resolution
      rule. `'system'` is a third explicit value that re-enables
      OS-driven auto-flip even when the account default is pinned
      to Light or Dark on this device. */
  themeOverride: 'light' | 'dark' | 'system' | null;
  /** Plan 74 — when set, the user clicked "Replace manuscript" on a
      ready-stage book and the upload view will treat the next
      successful import as a re-upload (route through the diff modal
      instead of through ConfirmMetadata + new analysis). Cleared on
      Apply / Discard or whenever the upload stage exits. Transient —
      not persisted. */
  reuploadingBookId: string | null;
  /** #6866 — the book whose characters are being merged, for as long as the page is blocked
      (`mergeKeepingSaves`). Transient. */
  mergingBookId?: string | null;
  /** Plan 102 — true while the global Queue modal is open. The modal is
      mounted in Layout and reachable from the top-bar queue chip + the
      Generate view's "View queue" button (below 412 px: the menu drawer's
      Generation queue row, #4879). */
  queueModalOpen: boolean;
  /** Plan 108 Wave 5 — true while the "Rebaseline the series" modal is
      open. Opened from the Voices view's rebaseline button (only when a
      book is loaded so the series-scoped write has an anchor). */
  rebaselineModalOpen: boolean;
  /** Plan 108 follow-up — the book the rebaseline modal targets. The
      book-scoped Voices tab passes the open book; the per-series buttons
      on the global Voices view pass the series' representative book (the
      one whose principal cast seeds the modal). Null when closed. */
  rebaselineBookId: string | null;
  /** Set while the "Choose voice model" prompt shown before a generation
      run is open. Lets the user pick the Qwen tier (0.6B fast / 1.7B quality)
      at the moment they start generating, defaulting to whatever the cast is
      pinned to. The actual start (`requestStartGeneration`) is dispatched by
      the modal's confirm, after the tier is applied to the cast. `fallbackConfirmed`
      is set when the fe-46 voice-readiness gate's "Proceed anyway" opened this
      prompt, and rides through to the enqueue call so the per-chapter fallback
      gate doesn't re-prompt for this run's chapters. Transient. */
  startGenPrompt: { fallbackConfirmed?: boolean } | null;
  /** fe-46 — set when `startGenerationFlow` finds a speaking Qwen character
      with no designed voice; the voice-readiness gate modal renders instead
      of (before) the tier prompt. Transient. */
  voiceReadinessGate: { bookId: string } | null;
  /** Plan 276 (fs-cast-readiness) — set when `startGenerationFlow` finds a
      cloned voice that will not resolve on its routed engine (revoked,
      wrong engine, a terminal derive failure, or a missing master/transcript
      it needs to derive). Fires independently of the voice-readiness gate
      above and of the Qwen tier prompt — see `start-generation-flow.ts`'s
      ordering comment. Transient. */
  cloneReadinessGate: { bookId: string } | null;
  /** Plan 276 — true while `startGenerationFlow` is awaiting its
      `fetchVoiceLibrary` round-trip. The "Approve cast & start generating" /
      "Resume generation" CTAs disable on this so a slow fetch can't be
      double-clicked into two starts. */
  startGenerationPending: boolean;
  /** #3141 step 5 — per-run phase-model picks made from the analysing view's
      PhaseModelSwap control, keyed by manuscript id. Applies only to the next
      analysis run started from that view; never written to UserSettings.
      Cleared for a manuscript once its pick has been sent on a start request. */
  analyzerPhasePicks: Record<string, { phase0?: string; phase1?: string }>;
  /** #3400 — the books whose chapter restructure (merge / split / reorder /
      exclude / refresh titles) is in flight. A restructure re-keys the book's
      sentences, so it counts as foreground work for the book
      (selectBookHasForegroundWork): an emotion-detection run snapshotted the
      old structure and ends, and none starts, until it is over; and no other
      writer touches the book's manuscript or state.json meanwhile
      (restructure-guard-middleware). One marker per book, so one book's
      request ending never lowers another's. Transient. */
  restructuringBooks: Record<string, true>;
  /** #3400 — per book, how many restructures have BEGUN (bumped by
      setRestructuringBook). A detached run captures its book's
      count at start and ends once it moves: `restructuringBooks` alone cannot
      tell a restructure that began and finished between two of its
      annotations. Transient. */
  restructureEpochs: Record<string, number>;
}

const initialState: UiState = {
  stage: { kind: 'books' },
  currentTrack: null,
  matchDetailFor: null,
  regenChapter: null,
  regenInitialScope: null,
  regenCharacterCtx: null,
  previewRegen: null,
  openRevision: null,
  revisionOpInFlight: false,
  revisionOpsInFlight: 0,
  staleAudio: null,
  revisionHistoryFor: null,
  showDriftReport: false,
  driftReportCharacterFilter: null,
  driftReportScope: 'book',
  selectedModel: null,
  ttsModelKey: DEFAULT_TTS_MODEL,
  selectedModelExplicit: false,
  ttsModelKeyExplicit: false,
  themeOverride: null,
  reuploadingBookId: null,
  mergingBookId: null,
  queueModalOpen: false,
  rebaselineModalOpen: false,
  rebaselineBookId: null,
  startGenPrompt: null,
  voiceReadinessGate: null,
  cloneReadinessGate: null,
  startGenerationPending: false,
  analyzerPhasePicks: {},
  restructuringBooks: {},
  restructureEpochs: {},
};

export const uiSlice = createSlice({
  name: 'ui',
  initialState,
  reducers: {
    /* ── Stage transitions ──────────────────────────────────────────── */
    goHome: (s) => {
      s.stage = { kind: 'books' };
    },
    openVoices: (s) => {
      s.stage = { kind: 'voices' };
    },
    openChangelog: (s) => {
      s.stage = { kind: 'changelog' };
    },
    openAccount: (s) => {
      s.stage = { kind: 'account' };
    },
    /* fs-18 — all-users Admin watch console (was openWorktrees, plan 86).
       Always dispatchable now; the dev-only worktree list lives inside the
       view behind import.meta.env.DEV. */
    openAdmin: (s) => {
      s.stage = { kind: 'admin' };
    },
    /* fs-23 — In-app Model Manager, reached from the Admin view. */
    openModelManager: (s, a: PayloadAction<{ endpointId?: string; endpointField?: string } | undefined>) => {
      s.stage = { kind: 'model-manager', endpointId: a.payload?.endpointId, endpointField: a.payload?.endpointField };
    },
    /* fs-21 — first-run setup wizard, reached on the boot gate or from Account. */
    openSetup: (s) => {
      s.stage = { kind: 'setup' };
    },
    /* Wave 3 — /about brand page, reached from the Admin view. */
    openAbout: (s) => {
      s.stage = { kind: 'about' };
    },
    /* fe-29 — offline Help / troubleshooting view, reached from the top-bar
       "?" button and Account; deep-linked per failure code via ?code=. */
    openHelp: (s, a: PayloadAction<{ focusCode?: string } | undefined>) => {
      s.stage = { kind: 'help', focusCode: a.payload?.focusCode };
    },
    /* Advanced configuration — tune model, generation, and QA knobs. */
    openAdvanced: (s) => {
      s.stage = { kind: 'advanced' };
    },
    startNewBook: (s) => {
      s.stage = { kind: 'upload' };
    },
    manuscriptUploaded: (
      s,
      a: PayloadAction<{ bookId?: string; manuscriptId?: string | null }>,
    ) => {
      if (s.stage.kind !== 'upload') return;
      s.stage = {
        kind: 'analysing',
        bookId: a.payload?.bookId,
        manuscriptId: a.payload?.manuscriptId ?? null,
      };
    },
    analysisComplete: (s, a: PayloadAction<{ bookId?: string }>) => {
      if (s.stage.kind !== 'analysing') return;
      const bookId = a.payload?.bookId || s.stage.bookId || 'ns';
      s.stage = { kind: 'confirm', bookId, openProfileId: null };
    },
    confirmCast: (s) => {
      if (s.stage.kind !== 'confirm') return;
      /* fe-46 — land on Cast first so voice design is a taught step of the
         flow (confirm → Cast → Manuscript → Generate), not a detour;
         `openBook` already defaults reopened books to Cast, so this removes
         an inconsistency rather than introducing a new one. */
      s.stage = { kind: 'ready', bookId: s.stage.bookId, view: 'cast', ...READY_DEFAULTS };
    },
    reanalyse: (s, a: PayloadAction<{ manuscriptId?: string | null } | undefined>) => {
      if (s.stage.kind !== 'confirm') return;
      s.stage = {
        kind: 'analysing',
        bookId: s.stage.bookId,
        manuscriptId: a.payload?.manuscriptId ?? null,
      };
    },
    openBook: (
      s,
      a: PayloadAction<{ id: string; status: string; manuscriptId?: string | null }>,
    ) => {
      const { id, status, manuscriptId } = a.payload;
      if (status === 'analysing')
        s.stage = { kind: 'analysing', bookId: id, manuscriptId: manuscriptId ?? null };
      else if (status === 'cast_pending')
        s.stage = { kind: 'confirm', bookId: id, openProfileId: null };
      else {
        const view: View =
          status === 'complete' ? 'listen' : status === 'generating' ? 'generate' : 'cast';
        /* 'cast' also covers voices_pending (cast confirmed, generation not yet
           started) — a reopened book lands on voice design, not Generate.
           Asserted in ui-slice.test.ts. */
        s.stage = { kind: 'ready', bookId: id, view, ...READY_DEFAULTS };
      }
    },

    /* ── Ready-state mutations ──────────────────────────────────────── */
    changeView: (s, a: PayloadAction<View>) => {
      if (s.stage.kind !== 'ready') return;
      s.stage.view = a.payload;
    },
    /* Pure-signal intent: "the user explicitly asked to START generating this
       book" (dispatched by the "Approve cast & start generating" button). Holds
       no state and never persists — it exists solely so the generation-stream
       middleware can auto-enqueue the book's queued chapters on this ONE action
       and never on a passive open/hydrate/view-switch. See
       docs/features/archive/137-reopen-never-auto-enqueues.md. */
    requestStartGeneration: (_s, _a: PayloadAction<{ fallbackConfirmed?: boolean } | undefined>) => {},
    /* Open / close the pre-generation "Choose voice model" prompt (P3). Only
       the fe-46 voice-readiness gate's "Proceed anyway" passes a payload. */
    openStartGenPrompt: (s, a: PayloadAction<{ fallbackConfirmed?: boolean } | undefined>) => {
      s.startGenPrompt = { fallbackConfirmed: a.payload?.fallbackConfirmed };
    },
    closeStartGenPrompt: (s) => {
      s.startGenPrompt = null;
    },
    /* fe-46 — pre-flight voice-readiness gate, opened by `startGenerationFlow`
       instead of the tier prompt when a speaking Qwen character has no
       designed voice. */
    openVoiceReadinessGate: (s, a: PayloadAction<{ bookId: string }>) => {
      s.voiceReadinessGate = a.payload;
    },
    closeVoiceReadinessGate: (s) => {
      s.voiceReadinessGate = null;
    },
    /* Plan 276 — opened by `startGenerationFlow` instead of the tier prompt
       when a cloned voice would not resolve on its routed engine. Mirrors
       `openVoiceReadinessGate` above. */
    openCloneReadinessGate: (s, a: PayloadAction<{ bookId: string }>) => {
      s.cloneReadinessGate = a.payload;
    },
    closeCloneReadinessGate: (s) => {
      s.cloneReadinessGate = null;
    },
    /* Plan 276 — toggled around `startGenerationFlow`'s `fetchVoiceLibrary`
       await so the CTA can disable while in flight. */
    setStartGenerationPending: (s, a: PayloadAction<boolean>) => {
      s.startGenerationPending = a.payload;
    },
    setCurrentChapterId: (s, a: PayloadAction<number>) => {
      if (s.stage.kind !== 'ready') return;
      s.stage.currentChapterId = a.payload;
    },
    setOpenProfileId: (s, a: PayloadAction<string | null>) => {
      /* Drawer is reachable from cast-confirmation too — clicking a card on
         the "Meet the cast" screen opens the same ProfileDrawer that
         hangs off the ready-stage cast view. */
      if (s.stage.kind !== 'ready' && s.stage.kind !== 'confirm') return;
      s.stage.openProfileId = a.payload;
    },

    /* ── URL hydration ──────────────────────────────────────────────── */
    hydrateFromUrl: (s, a: PayloadAction<Stage>) => {
      if (a.payload && a.payload.kind) s.stage = a.payload;
    },

    /* ── Cross-cutting overlays ─────────────────────────────────────── */
    setCurrentTrack: (s, a: PayloadAction<number | null>) => {
      s.currentTrack = a.payload;
    },
    setMatchDetailFor: (s, a: PayloadAction<string | null>) => {
      s.matchDetailFor = a.payload;
    },
    setRegenChapter: (s, a: PayloadAction<Chapter | null>) => {
      s.regenChapter = a.payload;
      /* Closing the modal (payload=null) clears any per-open scope override so
         the next per-chapter Regenerate falls back to the modal's default. */
      if (a.payload == null) s.regenInitialScope = null;
    },
    setRegenInitialScope: (s, a: PayloadAction<RegenScope | null>) => {
      s.regenInitialScope = a.payload;
    },
    setRegenCharacterCtx: (s, a: PayloadAction<RegenCharacterCtx | null>) => {
      s.regenCharacterCtx = a.payload;
    },
    setPreviewRegen: (s, a: PayloadAction<PreviewRegenCtx | null>) => {
      s.previewRegen = a.payload;
    },
    /** Plan 286 (OD31) — the preview's book was re-parsed, its manuscript
        replaced, its chapters restructured, or the book deleted. Chapter ids
        may now mean different chapters, and the server dropped any pending
        entry for the touched chapters, so the preview cannot be resumed: drop it.
        The new take stays as the chapter's audio (nothing is restored). Also
        used when the preview's own chapter is excluded (#3919): there the
        server deletes the chapter's audio and keeps the queue entry, so
        neither of those holds. The queue dispatcher also calls it (#3919)
        when the preview's own entry is done-pruned with no review completion
        (a halt, another tab, an Include rolled back): there the queue entry
        is already dropped and the audio may be a new take. Only a
        preview of THAT book; a no-op otherwise. An open stub player is closed by
        the watcher's rule 2 (Task 21), since its stub is gone. */
    clearPreviewForBook: (s, a: PayloadAction<string>) => {
      if (s.previewRegen?.bookId === a.payload) s.previewRegen = null;
    },
    setRestructuringBook: (s, a: PayloadAction<string>) => {
      s.restructuringBooks[a.payload] = true;
      s.restructureEpochs[a.payload] = (s.restructureEpochs[a.payload] ?? 0) + 1;
    },
    clearRestructuringBook: (s, a: PayloadAction<string>) => {
      delete s.restructuringBooks[a.payload];
    },
    setOpenRevision: (s, a: PayloadAction<OpenRevision | null>) => {
      s.openRevision = a.payload;
    },
    beginRevisionOp: (s) => {
      s.revisionOpsInFlight += 1;
      s.revisionOpInFlight = true;
    },
    endRevisionOp: (s) => {
      s.revisionOpsInFlight = Math.max(0, s.revisionOpsInFlight - 1);
      s.revisionOpInFlight = s.revisionOpsInFlight > 0;
    },
    /* Plan 286 (OD30) — set the preview's stub AND open it, in ONE action.
       Two separate dispatches (setPreviewRegen with the stub, then
       setOpenRevision) let the player watcher run between them: with a
       cached entry for the chapter, the watcher's rule 1 would drop the
       stub while no player is open, then rule 2 would hide the stub
       player the second dispatch opens — nothing opens, no toast. In one
       action the watcher sees the stub player already open, so rule 1
       switches it to the cached entry instead. No-op without a preview. */
    openPreviewStub: (s, a: PayloadAction<Revision>) => {
      if (!s.previewRegen) return;
      s.previewRegen.stub = a.payload;
      s.openRevision = { kind: 'preview-stub' };
    },
    setStaleAudio: (s, a: PayloadAction<UiState['staleAudio']>) => {
      s.staleAudio = a.payload;
    },
    clearStaleAudio: (s) => {
      s.staleAudio = null;
    },
    setRevisionHistoryFor: (s, a: PayloadAction<{ chapterId: number | null } | null>) => {
      s.revisionHistoryFor = a.payload;
    },
    setShowDriftReport: (s, a: PayloadAction<boolean>) => {
      s.showDriftReport = a.payload;
      /* Closing the modal also clears any per-character scope and resets
         the book/series toggle so the next top-banner open starts on the
         active book's list. The "Show all characters" affordance is the
         in-modal escape hatch for the character filter; "This book" /
         "Series" pills are the equivalent for the scope toggle. */
      if (!a.payload) {
        s.driftReportCharacterFilter = null;
        s.driftReportScope = 'book';
      }
    },
    setDriftReportScope: (s, a: PayloadAction<'book' | 'series'>) => {
      s.driftReportScope = a.payload;
    },
    /* Pill click on a cast row — open the modal scoped to that
       character. One dispatch covers both the open + filter so the
       modal mounts on the right view without a flash of the full
       list. */
    openDriftReportForCharacter: (s, a: PayloadAction<string>) => {
      s.driftReportCharacterFilter = a.payload;
      s.showDriftReport = true;
    },
    /* "Show all characters" affordance — drop the filter without
       closing so the user can navigate from one character's drift to
       the full picture without re-opening. */
    clearDriftReportCharacterFilter: (s) => {
      s.driftReportCharacterFilter = null;
    },
    setSelectedModel: (s, a: PayloadAction<string>) => {
      s.selectedModel = a.payload;
      s.selectedModelExplicit = true;
    },
    /* Drop a per-run analyzer-model override and fall back to the saved
       account default. Clearing `selectedModelExplicit` re-arms the
       account-defaults seeder (see applyAccountDefaults), so a later
       settings hydrate/save keeps the picker in sync with the saved
       default. Fixes the sticky-override bug where an explicit pick (e.g.
       qwen3.5:4b chosen to dodge a Gemini block) silently shadowed the
       saved `analysisEngine` on every later run. Powers the "Reset to
       default" affordance on the override badge. */
    resetSelectedModelToDefault: (s, a: PayloadAction<string | null>) => {
      s.selectedModel = a.payload;
      s.selectedModelExplicit = false;
    },
    setTtsModelKey: (s, a: PayloadAction<TtsModelKey>) => {
      s.ttsModelKey = a.payload;
      s.ttsModelKeyExplicit = true;
    },
    setThemeOverride: (s, a: PayloadAction<'light' | 'dark' | 'system'>) => {
      s.themeOverride = a.payload;
    },
    /* Plan 102 — global Queue modal open/close. The modal is mounted in
       Layout and renders nothing when closed; both the top-bar queue chip
       and the Generate view's "View queue" button, plus (below 412 px) the
       menu drawer's Generation queue row, dispatch openQueueModal. */
    setMergingBook: (s, a: PayloadAction<string | null>) => {
      s.mergingBookId = a.payload;
    },
    openQueueModal: (s) => {
      s.queueModalOpen = true;
    },
    closeQueueModal: (s) => {
      s.queueModalOpen = false;
    },
    /* Plan 108 Wave 5 — "Rebaseline the series" modal open/close. Mounted
       in the Voices view; opened from the rebaseline button when a book is
       loaded. The payload carries the target book: the open book for the
       book-scoped tab, the series' representative book for the per-series
       buttons on the global Voices view. */
    openRebaselineModal: (s, a: PayloadAction<{ bookId: string }>) => {
      s.rebaselineModalOpen = true;
      s.rebaselineBookId = a.payload.bookId;
    },
    closeRebaselineModal: (s) => {
      s.rebaselineModalOpen = false;
      s.rebaselineBookId = null;
    },
    clearThemeOverride: (s) => {
      s.themeOverride = null;
    },

    /* Plan 74 — flip into re-upload mode and navigate to the upload
       view in one shot. The upload view reads `reuploadingBookId` on
       successful import and routes through the diff modal instead of
       through ConfirmMetadata. */
    startReupload: (s, a: PayloadAction<{ bookId: string }>) => {
      s.reuploadingBookId = a.payload.bookId;
      s.stage = { kind: 'upload' };
    },
    /* Plan 74 — clear the re-upload flag. Fired by the diff modal's
       Apply / Discard paths and on any non-upload stage transition. */
    clearReupload: (s) => {
      s.reuploadingBookId = null;
    },

    /* #3141 step 5 — set (or, with modelId null, clear) one phase's per-run
       pick for a manuscript. Dropping the last pick for a manuscript removes
       its entry entirely rather than leaving an empty object behind. */
    setPhaseModelPick: (
      s,
      a: PayloadAction<{ manuscriptId: string; phaseId: 0 | 1; modelId: string | null }>,
    ) => {
      const { manuscriptId, phaseId, modelId } = a.payload;
      const key = phaseId === 0 ? 'phase0' : 'phase1';
      const entry = { ...s.analyzerPhasePicks[manuscriptId] };
      if (modelId) entry[key] = modelId;
      else delete entry[key];
      if (entry.phase0 || entry.phase1) s.analyzerPhasePicks[manuscriptId] = entry;
      else delete s.analyzerPhasePicks[manuscriptId];
    },
    /* Clears both phases' picks for a manuscript — fired once its picks have
       been sent on a start request, so a later run starts from settings. */
    clearPhaseModelPicks: (s, a: PayloadAction<{ manuscriptId: string }>) => {
      delete s.analyzerPhasePicks[a.payload.manuscriptId];
    },
  },
  extraReducers: (builder) => {
    /* Seed-on-new-book: when the account settings hydrate (boot or save),
       and the user has not explicitly picked a per-session model, seed
       the UI's model selectors from the account defaults. Once the user
       changes a picker, the `…Explicit` flag flips and these reducers
       leave the value alone for the rest of the session. */
    /* #5127 — the chosen model or null, never the automatic one: whatever
       lands here is sent on the run. */
    const seedSelectedModel = (s: UiState, chosen: string | null) => {
      if (!s.selectedModelExplicit) {
        s.selectedModel = chosen || null;
      }
    };
    const applyAccountDefaults = (
      s: UiState,
      payload: {
        defaultAnalysisModel: string | null;
        defaultTtsModelKey: TtsModelKey;
        resolvedTtsModelKey?: TtsModelKey;
      },
    ) => {
      seedSelectedModel(s, payload.defaultAnalysisModel);
      /* Seed the session engine from the RESOLVED key (Qwen-when-installed),
         not the stored default — so a box with Qwen installed defaults to
         bespoke voices. Fall back to the stored key for an older server that
         doesn't send resolvedTtsModelKey. */
      const seedKey = payload.resolvedTtsModelKey ?? payload.defaultTtsModelKey;
      const validKey = TTS_MODEL_OPTIONS.some((m) => m.id === seedKey);
      if (!s.ttsModelKeyExplicit && validKey) {
        s.ttsModelKey = seedKey;
      }
    };
    builder
      .addCase(fetchAccountSettings.fulfilled, (s, a) => {
        applyAccountDefaults(s, a.payload);
      })
      .addCase(saveAccountSettings.fulfilled, (s, a) => {
        applyAccountDefaults(s, a.payload);
      })
      /* #5127 — the quiet re-read moves the analysis model only. */
      .addCase(refreshAccountSettings.fulfilled, (s, a) => {
        seedSelectedModel(s, a.payload.defaultAnalysisModel);
      });
  },
});

export const uiActions = uiSlice.actions;

/** #3141 step 5 — the per-run pick for one phase of a manuscript, or
    undefined when none is set (no manuscript id, or the user hasn't picked
    one for this run). */
export function selectPhaseModelPick(
  ui: UiState,
  manuscriptId: string | null | undefined,
  phaseId: 0 | 1,
): string | undefined {
  if (!manuscriptId) return undefined;
  const entry = ui.analyzerPhasePicks[manuscriptId];
  return phaseId === 0 ? entry?.phase0 : entry?.phase1;
}

/** Plan 286 (OD28) — the preview stub, shown (and counted in the Status
    popover) only while its own book is the active one. Navigating away
    hides it without clearing it. */
export const selectActivePreviewStub = (s: { ui: UiState }): Revision | undefined => {
  const pv = s.ui.previewRegen;
  const active = (s.ui.stage as { bookId?: string } | undefined)?.bookId ?? null;
  return pv?.stub && pv.bookId === active ? pv.stub : undefined;
};

export const uiSelectors = {
  stageKind: (s: RootState) => s.ui.stage.kind,
  /* Optional-chained on `s.ui` itself (matches manuscript.tsx's own inline
     version of this selector) — plenty of existing component tests render
     with a store that has no `ui` slice wired up at all; a strict `s.ui.stage`
     read would throw for them instead of just reporting "no book open". */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bookId: (s: RootState) => ((s as any).ui?.stage as { bookId?: string } | undefined)?.bookId ?? null,
  /* Same optional-chained tolerance as bookId above, for the same reason:
     components deep in the tree (e.g. SentenceEmotionControl inside
     ManuscriptView) are unit-tested with a store that has no `ui` slice. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ttsModelKey: (s: RootState) => (s as any).ui?.ttsModelKey ?? DEFAULT_TTS_MODEL,
  view: (s: RootState) => (s.ui.stage.kind === 'ready' ? s.ui.stage.view : null),
  chapterId: (s: RootState) => (s.ui.stage.kind === 'ready' ? s.ui.stage.currentChapterId : null),
  profileId: (s: RootState) =>
    s.ui.stage.kind === 'ready' || s.ui.stage.kind === 'confirm' ? s.ui.stage.openProfileId : null,
};
