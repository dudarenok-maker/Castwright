/* API client surface. Real backend lives behind the same `api.*` shape;
   the components never know whether they're talking to fetch() or to
   the mocks below.

   Toggle with VITE_USE_MOCKS=true (.env.development). */

import { BookInUseError, bookInUseSentence } from './book-read';
import type {
  BackupSnapshot,
  AppInfo,
  UpdateStatus,
  CompanionApkAvailability,
  Emotion,
  UpgradeStageResult,
  UpgradeStatePayload,
  UploadResponse,
  AnalyseResponse,
  VoiceMatchResponse,
  RevisionsResponse,
  BulkRevisionsResponse,
  ChapterAudio,
  GenerationTick,
  NotAChapterFailure,
  Character,
  Voice,
  CastVoice,
  VoiceSample,
  TtsModelKey,
  LibraryResponse,
  LibraryBook,
  VoiceLibraryResponse,
  ImportResponse,
  ConfirmBookRequest,
  ConfirmBookResponse,
  BookStateResponse,
  BookStateJson,
  ChangeLogEvent,
  PutStateRequest,
  PutStateResponse,
  SliceRevision,
  MergeRevisions,
  StateSlice,
  WorkspaceChangeLogResponse,
  UserSettings,
  UserSettingsPatch,
  AnalyzerEndpoint,
  AnalyzerEndpointInput,
  AnalyzerEndpointDetectRequest,
  AnalyzerEndpointDetectResult,
  DroppedQuotesResponse,
  AnalysisStateResponse,
  ActiveAnalysesResponse,
  CoverCandidate,
  BookExportRequest,
  BookExportJob,
  BookShareLink,
  ExportLanInfo,
  BaseVoice,
  TtsEngine,
  ChapterLoudness,
  ResourceTelemetryRecord,
  AnalyzerEvalRecord,
  ConfigResponse,
  ConfigValues,
  PromptState,
  PairSessionInfo,
  PublicDevice,
  LibraryStats,
  ContinueListeningItem,
  SeriesMemoryDetail,
  GpuDevicesResponse,
  AnalyzerDeviceResponse,
  AnalyzerGpuSplitResponse,
  BookQaReport,
  ReviewRequest,
  RevisionsState,
  AnalyzerCatalog,
  AnalyzerCatalogEntry,
  ModelCapabilityRecord,
  AnalyzerModelTestRequest,
  AnalyzerEndpointModelsPreviewRequest,
  AnalyzerEndpointModelsPreview,
  StructuredOutputMode,
} from './types';
import type { components as ApiComponents, paths as ApiPaths } from './api-types';
import type { LastVoice } from './last-voice-text';
import { revisionOpFailureFrom } from './revision-op-failure';
import { type DesignPhase, DESIGN_PHASE_ORDER } from './design-phase';
import { engineForModelKey } from './tts-models';
import { FRONTEND_ACCOUNT_DEFAULTS } from './account-defaults';
import { MAX_CLONE_TRANSCRIPT_CHARS } from './clone-transcript-limit';
import { ANALYSIS_STREAM_FAILED, ANALYSIS_STREAM_NO_RESULT } from './analysis-stream-codes';
import { endpointModelId, engineForModelId, parseEndpointModelId, type AnalysisEngine } from './model-id';
import { AUDIO_TAGS } from './audio-tags';
import { structuredOutputLabel } from './structured-output-label';
import { wrongRouteSuffix } from './analyzer-endpoints';
import { requestControlsLabelParts } from './extra-params';
import { manifestSlotFor } from '../../server/src/tts/clone-engines';
import { allKnobDescriptors } from '../../server/src/config/descriptors';
import { GROUPS as REGISTRY_GROUPS } from '../../server/src/config/registry';
import { initialCharacters } from '../data/characters';
import { initialSentences } from '../data/sentences';
import { ANALYSIS_NORTHERN_STAR, MOCK_STAGED_COVER_CANDIDATES } from '../mocks/canned-data';
import mockStagedCover from '../mocks/assets/staged-cover.jpg';
import { MOCK_DAMAGED_ROW_ID, MOCK_LIBRARY } from '../mocks/library';
import { mockQueueRequest } from '../mocks/mock-queue';
import { MOCK_SERIES_MEMORY } from '../mocks/series-memory';
import {
  HOLLOW_TIDE_LIBRARY,
  HOLLOW_TIDE_BOOK_STATES,
  HOLLOW_TIDE_POSED,
  HOLLOW_TIDE_VOICES,
  HOLLOW_TIDE_CONTINUE,
  HOLLOW_TIDE_LISTEN_PROGRESS,
  HOLLOW_TIDE_DRIFT_EVENTS,
  HOLLOW_TIDE_VOICE_LIBRARY,
  HOLLOW_TIDE_CLONE_TRANSCRIPT,
  COALFALL_VOICES,
} from '../mocks/marketing/hollow-tide';
import { MOCK_BASE_VOICES, MOCK_VOICE_LIBRARY } from '../mocks/voices';
import { MOCK_VOICE_LIBRARY_ENTRIES, MOCK_VOICE_LIBRARY_USAGE } from '../mocks/voice-library';
import { MATCH_FACTORS } from '../data/match-factors';
import { PENDING_REVISIONS } from '../data/revisions';
import {
  mockAcceptRevision,
  mockRejectRevision,
  mockDismissDrift,
  mockRestoreUnrecorded,
  mockRecordRender,
  getMockRevisions,
  hasMockRevisions,
  mockHasPrevious,
  mockAudioExt,
  resetMockRevisions,
  seedMockRevisions,
} from '../mocks/mock-revisions';
import { VOICE_DRIFT_EVENTS } from '../data/drift';
import { CHANGE_LOG_EVENTS } from '../data/change-log';
import { MOCK_QA_REPORT } from '../data/qa-report';
import { parseDuration } from './time';
/* Task 9 (#2246) — the language-guard seam: the four 409 sites route a
   language-unset failure to the global guard modal through this bus. */
import { emitLanguageGuard, isLanguageUnsetBody } from './language-guard-bus';
import { makeSecureUuid, makeSecureRandom } from './secure-random';
/* Bundled mock audio assets — two short tones so the a/b player + voice
   samples have something audible to render under VITE_USE_MOCKS. ~88 KB each.
   stub-a (440 Hz) is the "current/A" / preserved-previous tone; stub-b (880 Hz)
   is the voice-design preview tone. The A/B review's B side and chapter audio
   (the mini player) are generated silence of the mocked length instead — see
   silent-mp3.ts. */
import stubAudioA from '../mocks/audio/stub-a.mp3?url';
import stubAudioB from '../mocks/audio/stub-b.mp3?url';
import { silentMp3Url } from '../mocks/audio/silent-mp3';
import { buildInfo } from './build-info';
import { firstVersionIn } from './release-notes';
/* #3713 — every real call goes through `repairFetch`: the page-load repair epoch on each write, and a full
   reload when the server refuses one as older than a duplicate-bookId repair (lib/repair-epoch.ts). */
import { repairFetch as fetch } from './repair-epoch';

const USE_MOCKS = import.meta.env.VITE_USE_MOCKS === 'true';
/* Marketing screenshot capture flag (.env.marketing → `--mode marketing`).
   When set, the mock layer serves the additive "Hollow Tide" demo fixtures.
   Off in dev / e2e / prod. */
const DEMO_CAPTURE = import.meta.env.VITE_DEMO_CAPTURE === '1';

/* ── shared helpers ──────────────────────────────────────────────────── */

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function inferFormat(fileName?: string): 'markdown' | 'plaintext' | 'epub' | 'pdf' | 'mobi' | null {
  if (!fileName) return null;
  const m = fileName.toLowerCase().match(/\.([a-z0-9]+)$/);
  if (!m) return null;
  const map: Record<string, 'markdown' | 'plaintext' | 'epub' | 'pdf' | 'mobi'> = {
    md: 'markdown',
    markdown: 'markdown',
    txt: 'plaintext',
    text: 'plaintext',
    epub: 'epub',
    pdf: 'pdf',
    mobi: 'mobi',
    azw3: 'mobi',
  };
  return map[m[1]] ?? null;
}

/* ── argument types ──────────────────────────────────────────────────── */

export interface UploadArgs {
  /** Inline text (used for paste + .md/.txt sample). */
  text?: string;
  /** Raw file (used for binary formats like PDF/EPUB). */
  file?: File;
  fileName?: string;
  format?: 'markdown' | 'plaintext' | 'epub' | 'pdf' | 'mobi';
}
/** Realtime "what's running right now" payload piggybacked on phase ticks.
    Server emits one of these every 500ms while any stage-2 chapter is in
    flight; the analysing view renders one elapsed-of-estimate row per
    in-flight chapter, so a slow chapter doesn't visually hide the chapters
    progressing alongside it. */
export interface AnalysisLiveChapter {
  chapterIndex: number;
  chapterTitle: string;
  elapsedMs: number;
  estMs: number;
  /** How many sections of this chapter the analyzer has finished so far.
      Only present when sectionsTotal > 1 (multi-section chapters). */
  sectionsDone?: number;
  /** Total sections this chapter was split into.
      Absent or ≤ 1 means the chapter is a single section — no sub-bar. */
  sectionsTotal?: number;
  /** Sentences attributed so far (committed exact + in-flight marker count).
      Absent until the chapter enters sentence mode. */
  sentencesDone?: number;
  /** Self-calibrated sentence total (shown with a leading `~`). */
  sentencesTotal?: number;
  /** Once true, the row shows the sentence headline; one-way per chapter
      (set server-side so a reload can't revert it). */
  inSentenceMode?: boolean;
}
export interface AnalysisLiveInfo {
  totalChapters: number;
  chapters: AnalysisLiveChapter[];
}
export interface AnalysisHeartbeat {
  phaseId: number;
  /** Bytes of model output received so far on the in-flight LLM call. */
  receivedBytes: number;
  /** Smoothed throughput across the call (receivedBytes / elapsedMs). */
  charsPerSec: number;
  /** Wall-clock since the LLM call started. */
  elapsedMs: number;
  /** Wall-clock since the previous chunk landed — large values during a
      live call mean the model has stalled. */
  sinceLastChunkMs: number;
  /** Stage 2 only: 1-based chapter index this heartbeat is reporting on. */
  chapterIndex?: number;
}

export interface AnalyseOpts {
  /** Lets callers (the analysing view's useEffect cleanup) tear down the
      underlying SSE fetch when the effect re-runs. Without this, a
      "Try again" / model-switch click leaves the previous fetch alive
      until the browser GC's it — at concurrency=1 the server keeps
      working on the old request while the new one queues, manifesting
      to the user as cascading aborts in the server log. */
  signal?: AbortSignal;
  onPhase?: (e: {
    phaseId: number;
    progress: number;
    live?: AnalysisLiveInfo;
    model?: string;
    /** #3084 wave 3d review pass 4 (J) — set only once the run has switched to a fallback target: the
        run's combined engine and the card an endpoint target holds. The live snapshot follows them. */
    analysisEngine?: AnalysisEngine;
    analysisGpu?: string;
    /** #5156 — set only on the catch-up replay: each phase's last reported model, by phase id. */
    phaseModels?: Record<number, string>;
  }) => void;
  /** Narrative log lines streamed from the server. Surface them in the
      active phase so the user sees real progress (e.g. detected characters,
      sentence counts) instead of canned snippets. */
  onLog?: (e: { phaseId: number; message: string }) => void;
  /** Streaming chunk heartbeat from the analyzer's LLM call. Throttled
      server-side to ~one event per 2s. Designed to render as a live
      one-liner under the active phase header — does NOT enter the log
      buffer, so it can't pollute the cached phase summary. */
  onHeartbeat?: (e: AnalysisHeartbeat) => void;
  /** Refined total-remaining-ms estimate emitted after each chapter
      completes. The server computes this from observed wall-clock
      throughput, so it tracks whichever model the user actually picked
      (Gemini ≈ 4ms/char, local Ollama ≈ 10ms/char). Drives the heading's
      "~N minutes" line — it replaces the static word-count-based
      describeSize string once the first chapter lands. */
  onEta?: (e: { remainingMs: number }) => void;
  /** Live cast snapshot from Phase 0a (per-chapter cast detection). The
      server emits this after each chapter's cast lands, with the full
      running roster. Drives the analysing-view live cast preview so the
      user sees characters appear chapter-by-chapter instead of waiting
      for a whole-book Phase 0 pass to finish. */
  onCastUpdate?: (e: { characters: import('./types').Character[] }) => void;
  /** A chapter's Phase 0a cast detection threw across the analyzer's
      built-in retry. The run continues without it; the chapter id is
      persisted to the analysis cache so the analysing view can render a
      per-chapter Retry button. Emitted by both the full and subset
      analysis routes. */
  onChapterFailed?: (e: {
    chapterId: number;
    message: string;
    code?: string;
    remediation?: string;
    /** Which phase failed (plan 287). Absent only from a pre-287 server. */
    phase?: 'cast' | 'attribution';
  }) => void;
  /** A previously-failed chapter just had its Phase 0a re-run succeed
      (either via the main route re-queueing failedChapterIds on resume,
      or via the subset retry route). The chapter id has been cleared
      from cache.failedChapterIds server-side. The analysing view drops
      the corresponding Retry row in response so the panel never lags
      behind the cache. Emitted by both the full and subset routes. */
  onChapterResolved?: (e: { chapterId: number }) => void;
  /** The Gemini rate limiter delayed a request to stay under RPM/TPM/RPD
      or to honor a 429 retry-delay. The analysing view renders a
      "Throttling Gemini … · resuming in Ns" pill on the affected
      per-chapter row instead of letting it look like a hang. Only
      emitted when the wait exceeds ~1s. */
  onThrottle?: (e: {
    phaseId: number;
    chapterIndex: number;
    model: string;
    waitMs: number;
    reason: 'rpm' | 'tpm' | 'rpd' | 'retry-after';
  }) => void;
  /** One-shot event emitted at Phase 0 entry when the analyzer has
      pre-seeded its per-chapter prompt with characters carried over
      from prior books in the same series (plan 04 + plan 09). The
      analysing view renders a small "Carrying in N characters from
      prior books" pill so the user sees the context being applied.
      `names` is the first three for display; `count` is the total. */
  onSeriesPrior?: (e: { count: number; names: string[] }) => void;
  /** A non-fatal advisory from the server (today only the non-story
      reasoning-overflow fallback, `analyzer-reasoning-overflow-nonstory`).
      Both the full-book and the subset stream can emit it. */
  onWarning?: (warning: { code: string; message: string }) => void;
  /** Override the server's default analysis model (e.g. 'gemini-3-flash-preview').
      Sent as JSON body to POST /api/manuscripts/:id/analysis. */
  model?: string;
  /** #3141 step 5 — per-run picks from the analysing view's PhaseModelSwap
      control (never written to UserSettings). Take effect for this run only;
      the server's phaseModel precedence (env → phaseModel → model → saved
      per-phase settings → default) applies them ahead of `model` above. */
  phase0Model?: string;
  phase1Model?: string;
  /** Discard any cached partial progress for this manuscript before running.
      The "Start fresh" button in the analysing view sets this. */
  fresh?: boolean;
  /** Explicit opt-in to accept a stage1 shrink. The server emits
      `stage1_shrink_refused` when a new roster would replace a much
      larger existing one (default: refuse when new < 0.5 * old AND old
      >= 3 characters). The analysing view surfaces the choice as an
      "Accept smaller roster" button; clicking re-fires the request
      with this flag set, which bypasses the gate for that attempt. */
  allowStage1Shrink?: boolean;
  /** #6868 — the user's "Analyse without the saved voices" after `saved-voices-damaged`.
      Only the click that asks for it sends it, on one request: never an automatic
      retry, a reconnect or a resume. */
  analyseWithoutSavedVoices?: boolean;
  /** Subset route only (#3774): what is starting the run. The server keeps it on the
      job and reports it on `GET /analysis/state`, so a client that rebuilds its
      snapshot keeps the include-origin block. Absent = a re-analyse. */
  origin?: 'include' | 'reanalyse';
}
export interface MatchArgs {
  bookId: string;
  characters: Character[];
}
export interface MergeCharactersArgs {
  bookId: string;
  sourceId: string;
  targetId: string;
  /** #6391 — the yes to `last_voice`. */
  confirmLastVoice?: true;
}
export interface MergeCharactersResponse {
  characters: Character[];
  /** #6911 — absent from the mock, which keeps no revisions. */
  mergeRevisions?: MergeRevisions;
  /** Plan 317 — what happened to the merged character's linked characters. Absent from the mock. */
  followers?: ApiComponents['schemas']['VoiceFollowers'];
}
/* Tier-2b diminutive merge-suggestions (Task 12). Sourced from api-types.ts. */
export type MergeSuggestion = ApiComponents['schemas']['MergeSuggestion'];
/* Plan 286 (OD29) — what finalize did with A/B review state (Task 7). */
type ReviewOutcome = ApiComponents['schemas']['ReviewOutcome'];
/* POST /api/books/:bookId/cast/:characterId/series-patch — cross-book
   Compare save propagation. Applies the patch to the source character
   AND every series-sibling cast.json row that the plan-94 dedup rule
   recognises as the same person (case/punct-insensitive name+alias
   match). Body is intentionally narrow: voice override + audio-affecting
   fields are NOT accepted here (those are book-local decisions).
   Response separates successful writes from failed ones so the caller
   can surface a per-book error toast alongside the success toast. */
export interface SeriesPatchCharacterArgs {
  bookId: string;
  characterId: string;
  patch: {
    gender?: 'male' | 'female' | 'neutral';
    ageRange?: 'child' | 'teen' | 'adult' | 'elderly';
    tone?: {
      warmth?: number;
      pace?: number;
      authority?: number;
      emotion?: number;
    };
  };
}
export interface SeriesPatchTarget {
  bookId: string;
  bookTitle: string;
  characterId: string;
}
export interface SeriesPatchFailure {
  bookId: string;
  bookTitle: string;
  error: string;
}
export interface SeriesPatchCharacterResponse {
  updated: SeriesPatchTarget[];
  failed: SeriesPatchFailure[];
}
/* Symmetric "best-of-both" profile merge across the current book and a
   matched library book: both end up with the same merged identity (longest
   description wins, attributes / aliases unioned, source wins on identity
   conflicts), while each side keeps its own audio identity, per-book
   metrics, and per-book evidence. Server returns both merged records so
   the confirm view can refresh its in-memory source character. */
export interface OverrideLibraryCastArgs {
  sourceBookId: string;
  sourceCharacterId: string;
  targetBookId: string;
  targetCharacterId: string;
}
export interface OverrideLibraryCastResponse {
  source: Character;
  target: Character;
}
/* Manual continuity link to a prior series book — used when the
   auto-matcher's name-score floor missed a legitimate link (e.g. "Hart"
   in book 1 vs "Hartwell Brennan Vale" in book 2). Server appends
   source.name to the prior book's character.aliases on disk, then
   returns the matchedFrom payload the frontend dispatches via
   castActions.applyManualMatch so the "Continuity preserved" footer +
   "Sync profile" checkbox light up exactly like an auto-match (except on
   a locked or tuned row, which records no matchedFrom and shows no footer). */
export interface LinkPriorCharacterArgs {
  bookId: string;
  sourceCharacterId: string;
  targetBookId: string;
  targetCharacterId: string;
  /** #6391 — the yes to `last_voice`. */
  confirmLastVoice?: true;
}
/* POST /api/books/:bookId/cast/link-prior — generated from openapi.yaml.
   `castVoices` is the voice of the book's rows after the link (takeCastVoices);
   `matchedFrom.byHand` is set when the link was saved (applyManualMatch). */
export type LinkPriorCharacterResponse =
  ApiPaths['/api/books/{bookId}/cast/link-prior']['post']['responses']['200']['content']['application/json'];
/* Series roster — the union of confirmed casts across every prior book
   in the same (author, series). Powers the Profile Drawer's "From prior
   books in <series>" optgroup so the user can manually link to a
   character the auto-matcher missed. Standalones, unconfirmed casts,
   and the source book itself are excluded by the server. */
export interface SeriesRosterEntry {
  id: string;
  name: string;
  bookId: string;
  bookTitle: string;
  voiceId?: string;
  aliases?: string[];
  gender?: 'male' | 'female' | 'neutral';
  ageRange?: 'child' | 'teen' | 'adult' | 'elderly';
}
export interface SeriesRosterResponse {
  characters: SeriesRosterEntry[];
}
/* GET /api/books/:bookId/series-cast — the FULL cast (every cast.json field:
   lines, voiceStyle, overrideTtsVoices, ttsEngine, voiceId, …) of every OTHER
   confirmed book in the same (author, series). Distinct from getSeriesRoster's
   thin entries — the rebaseline modal needs the same shape getBookState
   returns so it can merge series-mates onto the anchor cast (merge-series-cast.ts).
   Each character also carries `sourceBookId`/`sourceBookTitle` provenance, and
   `sourceBookLanguage` when that book sets one. */
export interface SeriesCastResponse {
  characters: import('./types').Character[];
  /* Titles of the series' books that cannot be read (#6601). An older server does not send it. */
  unreadableBooks?: string[];
}
/* POST /api/books/:bookId/cast/add-from-roster — add a new local
   character pulled from a prior series-mate's cast. Used by the
   manuscript-view reassign picker when the analyzer missed a
   recurring series character entirely (no local row to link via the
   sibling cast/link-prior endpoint). Server appends a new row to the
   source book's cast.json with voiceId + voiceState='reused' +
   matchedFrom populated, and returns the full new character record so
   the frontend can dispatch castActions.addCharacter and immediately
   reassign the sentence in one click. */
export interface AddFromSeriesRosterArgs {
  bookId: string;
  targetBookId: string;
  targetCharacterId: string;
}
export interface AddFromSeriesRosterResponse {
  character: import('./types').Character;
}
/* POST /api/books/:bookId/cast/create — mint a brand-new cast member that
   was not discovered during analysis (e.g. a narrator added by the user, or
   a character the analyzer missed). Server appends the row to cast.json and
   returns the full character record so the frontend can dispatch
   castActions.addCharacter immediately. */
export interface CreateCharacterFields {
  name: string;
  gender?: 'male' | 'female' | 'neutral';
  ageRange?: 'child' | 'teen' | 'adult' | 'elderly';
  role?: string;
}
export interface CreateCharacterResponse {
  character: import('./types').Character;
}
/* POST /api/books/:bookId/cast/unlink-alias — split a misplaced alias
   chip off its current character and back into its own standalone cast
   member. Server reads the preserved Phase-0a chapterCast to identify
   which chapters originally featured the alias, then returns candidate
   sentence ids (sentences currently attributed to the source character
   in those chapters) so the frontend's reattribute modal can let the
   user move the right lines via the existing per-sentence picker.
   No sentence rewrites happen server-side. */
export interface UnlinkAliasArgs {
  bookId: string;
  sourceCharacterId: string;
  aliasName: string;
}
export interface UnlinkAliasImpactedChapter {
  chapterId: number;
  candidateSentenceIds: number[];
}
export interface UnlinkAliasResponse {
  /** The newly-minted standalone character — frontend appends this to
      the cast slice via a delta reducer rather than replacing the full
      list. */
  newCharacter: Character;
  /** #6283: rows of this book that left a shared voice. */
  leftShare?: string[];
  /** Chapters whose Phase-0a roster originally listed this alias, each
      with the IDs of sentences currently attributed to the source
      character so the Reassign Lines modal (unlink source) can render
      them as candidates. */
  impactedChapters: UnlinkAliasImpactedChapter[];
}
/* POST /api/books/:bookId/cast/add-alias — append a name to a
   character's aliases list (idempotent; case-insensitive dedup; rejects
   the character's own name to keep self-aliases out). Future analyzer
   runs of subsequent books in the series will route the alias to this
   character via the matcher. */
export interface AddAliasArgs {
  bookId: string;
  characterId: string;
  aliasName: string;
}
export interface AddAliasResponse {
  /** Echo of the addition: target character + the alias text, plus the
      `alreadyPresent` flag so the frontend can distinguish a no-op
      re-add from a fresh append without diffing the cast. */
  characterId: string;
  alias: string;
  alreadyPresent: boolean;
}
export interface RepointAliasArgs {
  bookId: string;
  sourceCharacterId: string;
  aliasName: string;
  targetCharacterId: string;
}
export interface RepointAliasResponse {
  /** Same lineage shape as unlink — candidate lines to (optionally) move to
      the target via the reused ReassignLinesModal (unlink source). */
  impactedChapters: UnlinkAliasImpactedChapter[];
  /** Target already carried the alias (or it equals the target's name). */
  alreadyPresent: boolean;
  /** #6283: rows of this book that left a shared voice. */
  leftShare?: string[];
}
/* POST /api/books/:bookId/cast/:characterId/voice-style/generate (single)
   and /cast/voice-style/generate-all (batch) — plan 108. The server makes
   ONE Gemini (`gemini-3.1-flash-lite`) call per character from the
   character's full profile + dialogue evidence, persists the resulting
   natural-language voice-design persona on the character in cast.json, and
   returns it. The batch route loops the cast (narrator skipped by default),
   tolerates per-character failures, and returns the successes keyed by
   character id alongside a per-character failure map. The persona seeds the
   Qwen sidecar's bespoke voice-design flow; the drawer UI (Wave 4) lets the
   user edit it. */
export interface GenerateVoiceStyleResponse {
  voiceStyle: string;
}
export interface GenerateAllVoiceStylesResponse {
  voiceStyles: Record<string, string>;
  failures: Record<string, string>;
}

/* Persona (`instruct`) read back from a character's already-DESIGNED Qwen
   voice sidecar (plan 149). The drawer calls this lazily to seed the "Voice
   persona" textarea when `character.voiceStyle` is empty but the voice is
   designed — so a reused/origin character whose persona was never mirrored
   onto `voiceStyle` still shows it (and isn't blocked from re-designing).
   `instruct` is '' when no sidecar/persona exists on disk. */
export interface FetchDesignedPersonaResponse {
  instruct: string;
}

/* Design + audition a bespoke Qwen voice for a cast member (plan 108,
   Wave 4). The server proxies the sidecar's /qwen/design-voice, which
   caches a reusable speaker embedding under a derived voiceId. The audition
   speaks the character's own line and is written into the voice-sample cache,
   so `previewUrl` IS the 12s sample — clicking "Play 12s" afterwards is a
   cache hit, not a second synthesis. The Profile Drawer plays `previewUrl`
   and, on Save, pins `voiceId` into overrideTtsVoices.qwen. */
export interface DesignQwenVoiceArgs {
  /** Natural-language persona. Defaults server-side to the character's
      persisted voiceStyle when omitted. */
  persona?: string;
  /** The voiceId path the /sample player will use as its cache scope — pass
      the same value the drawer would send to getVoiceSample. */
  sampleVoiceId: string;
  /** The TTS modelKey the sample is cached under (the Qwen sample key). */
  modelKey: TtsModelKey;
  /** Plan 161 — stage the design under a `-preview` sibling id instead of
      overwriting the live voice, so the A/B compare can audition it without
      committing. The drawer promotes it on approve / discards on cancel. */
  preview?: boolean;
  /** fs-25 — design an emotion VARIANT (whisper/angry/excited/sad) under
      `<base>__<emotion>` with an emotion-augmented instruct; the server records
      it on `overrideTtsVoices.qwen.variants[emotion]`. Omit for the base voice. */
  emotion?: Emotion;
  /** #6601 -- the series re-voice window: a book of the series that cannot be read does not
      refuse the design; the character moves to a voice that book cannot be on. */
  moveOffUnreadable?: boolean;
}

export interface DesignQwenVoiceResponse {
  /** Derived cache voiceId (the designed-voice embedding id — `…-preview`
      when designed with `preview: true`). */
  voiceId: string;
  /** Stable URL of the cached audition MP3 (= the 12s sample). Not a blob —
      nothing to revoke. */
  previewUrl: string;
  /** srv-43 — immutable per-voice identity returned by the design route.
      The drawer stamps this onto the in-memory voice so the /sample player
      can resolve the uuid-keyed storage key without a full cast refetch. */
  voiceUuid?: string;
  /** #6259 — an emotion variant only: the voices of the book's rows after it. */
  castVoices?: CastVoice[];
}

/** Plan 161 — promote a previewed design onto the character's stable voiceId
    (commit) or discard it (cancel). */
export interface PromoteQwenVoiceArgs {
  previewVoiceId: string;
  sampleVoiceId: string;
  modelKey: TtsModelKey;
  /** #6886 — the My voices id of the clone the page shows on the row, which the voice replaces. */
  replacesClone?: string;
}
export interface PromoteQwenVoiceResponse {
  /** Plan 317 — what happened to the linked characters. */
  followers?: ApiComponents['schemas']['VoiceFollowers'];
  /** The committed (stable) voiceId. */
  voiceId: string;
  /** #6429 — the voices of the book's rows: Keep may have moved other rows. */
  castVoices?: CastVoice[];
  /** URL of the audition cached under the committed id. */
  url: string;
  /** srv-43 — immutable per-voice identity returned by the promote route.
      The drawer stamps this onto the in-memory voice so the /sample player
      can resolve the uuid-keyed storage key without a full cast refetch. */
  voiceUuid?: string;
}

/** Optional scope for a voice-override write (plan 108). Default
    'workspace' (back-compat); 'series' limits the write to the
    (author, series) of `bookId`; with 'book' (#6243) the id is a character
    id, and only that row of `bookId` is written. */
export interface VoiceOverrideScope {
  scope?: 'series' | 'workspace' | 'book';
  bookId?: string;
  /** The character of `bookId` the write starts at: more than one can be on the voice id (#6604). */
  characterId?: string;
  /** #6391 — the answer to the question for a pick, with the `seriesDigest` it was asked with. */
  series?: 'all' | 'book';
  seriesDigest?: string;
  /** Series scope (#6609): the Qwen voice that character had before the first change that has not
      reached the series yet, null for none. */
  voiceBefore?: { voiceUuid?: string; libraryUuid?: string } | null;
  /** #6391 — the yes to `last_voice`. */
  confirmLastVoice?: true;
}
export interface StreamArgs {
  bookId: string;
  modelKey: TtsModelKey;
  /** Optional chapter subset; defaults to all chapters lacking audio on disk. */
  chapterIds?: number[];
  /** Re-synthesise even if a chapter's MP3 already exists. */
  force?: boolean;
  /** Used by the mock to drive its in-memory progress; ignored by the real
      implementation (the server knows what's on disk). Keep it optional so
      callers can stop providing it once the mock is gone. The full `Chapter`
      shape is what the middleware feeds back, including `characters` — the
      mock uses that to cycle the active speaker pill as progress advances. */
  getChapters?: () => Array<{
    id: number;
    state: string;
    progress?: number;
    totalLines?: number;
    characters: Record<string, string>;
    /** Hydrated duration string ('MM:SS' / 'HH:MM:SS' / '00:00' placeholder).
        Mock uses it to back-derive a plausible `durationSec` for the
        chapter_complete tick so the Listen-view chapter row flips to a
        real value when the fixture carries one. Empty / '00:00' falls
        back to a synthetic per-line average. */
    duration?: string;
  }>;
  /** Called just before each request leaves, reconnects included. Ignored by the mock. */
  onRequest?: () => void;
  /** Mock-only: false once `getChapters` returns another book's rows. */
  holdsBook?: () => boolean;
  onTick: (ev: GenerationTick & { type: GenerationTick['type'] }) => void;
  /** Mock-only: number of chapters to keep in-flight in parallel. Mirrors the
      server's `GEN_WORKERS` (default 1 — see plan 87 archive). The
      real `streamGeneration` ignores this; the mock uses it to interleave SSE
      events across K chapters so browser-level specs can pin the parallel-SSE
      contract. Defaults to 1 when unset, capped by the number of queued
      chapters at tick time. Vitest callers pass through the StreamArgs object;
      the e2e harness can additionally seed `window.__mockGenConcurrency` to
      override without touching the middleware. */
  mockGenConcurrency?: number;
  /** Plan 102 — workspace queue entry id this stream is fulfilling. Threaded
      to the server so it can stamp every tick (including the new `resume_from`
      ack) with the id, letting the frontend dispatcher correlate ticks back
      to the right queue row even when entries from different books interleave.
      Optional for back-compat — pre-plan-102 callers still work, ticks just
      don't carry the field. */
  queueEntryId?: string;
  /** Loud-fallback gate (generation.ts park-gate) — re-dispatch after a
      parked chapter's "Render anyway" confirmation so the server skips the
      park instead of re-queuing it. */
  fallbackConfirmed?: boolean;
  /** Plan 285 — single-chapter A/B review intent; forwarded in the POST body. */
  review?: ReviewRequest;
}
/** fs-26 — one SSE frame from the per-character splice endpoint. */
export type SpliceTick =
  | { type: 'splice_start'; chapterId: number; mode: 'remix' | 'rerecord'; characterId: string }
  | { type: 'progress'; chapterId: number; characterId?: string; progress: number }
  | { type: 'chapter_assembling'; chapterId: number; progress: number }
  /* Non-fatal advisory the splice route emits when a non-English book's reused
     DESIGNED voices were cleared (their baked manifest language ≠ the book's).
     The splice still proceeds — but the user must be told, so the runner
     middleware toasts it the same way generation-stream-runner does. */
  | { type: 'warning'; code?: string; message: string }
  | {
      type: 'splice_complete';
      chapterId: number;
      characterId: string;
      mode: 'remix' | 'rerecord';
      durationSec: number;
      segmentCount: number;
      hasPreviousAudio: boolean;
      /** Plan 285/286 — present only when finalize was asked to record A/B review state. */
      reviewOutcome?: ReviewOutcome;
    }
  /* #5034 — `code` is `take_details_pending` when the new take is live (#4320). */
  | { type: 'chapter_failed'; chapterId?: number; errorReason: string; code?: string; revisionId?: string; reviewOutcome?: ReviewOutcome };

export interface SpliceArgs {
  bookId: string;
  chapterId: number;
  /** `remix` applies a dB gain (no GPU); `rerecord` re-synthesises. */
  mode: 'remix' | 'rerecord';
  characterId: string;
  /** remix only — signed dB, clamped server-side to [-24, +24]. */
  gainDb?: number;
  /** rerecord only — optional subset of the character's segments. */
  segmentIndices?: number[];
  /** rerecord only — TTS model to synthesise with. */
  modelKey?: TtsModelKey;
  onTick: (ev: SpliceTick) => void;
  /** Optional cancellation (e.g. user cancels a multi-chapter batch). */
  signal?: AbortSignal;
}

/** Plan 179 — one SSE frame from the per-chapter audio-QA scan-and-repair
    endpoint. Frame names mirror the openapi `type` enum for
    `audioQaRepairChapter`; only the fields this frontend actually reads are
    modelled (the stream also carries per-segment scan detail the Listen-view
    consumer has no surface for). */
export type QaRepairTick =
  | { type: 'qa_scan'; chapterId: number; flaggedCount: number }
  | { type: 'splice_start'; chapterId: number }
  | { type: 'progress'; chapterId: number; progress: number }
  | { type: 'chapter_assembling'; chapterId: number; progress: number }
  /* Non-fatal advisory: a non-English book's reused DESIGNED voices were
     cleared because their baked manifest language differs from the book's.
     The repair still proceeds — but the re-recorded line will come back in a
     different voice than the one that was cleared, so the user must be told.
     Handled exactly like the generation and splice streams' `warning` arms. */
  | { type: 'warning'; code?: string; message: string }
  | {
      type: 'qa_repair_complete';
      chapterId: number;
      dryRun: boolean;
      repaired?: number[];
      stillSuspect?: number[];
      durationSec?: number;
      /** Plan 285/286 — present only when finalize was asked to record A/B review state. */
      reviewOutcome?: ReviewOutcome;
    }
  /* #5034 — `code` is `take_details_pending` when the new take is live (#4320). */
  | { type: 'chapter_failed'; chapterId?: number; errorReason: string; code?: string; revisionId?: string; reviewOutcome?: ReviewOutcome };

export interface QaRepairArgs {
  bookId: string;
  chapterId: number;
  onTick: (ev: QaRepairTick) => void;
  /** Optional cancellation. */
  signal?: AbortSignal;
}

export interface AudioArgs {
  bookId: string;
  chapterId: number;
  duration?: string;
}
export interface PollArgs {
  bookId: string;
}
export interface VoiceSampleArgs {
  voiceId: string;
  voice: Voice;
  modelKey: TtsModelKey;
  text?: string;
  /* Optional character context — description, evidence quotes, gender, age,
     tone — that the server uses to pick a more appropriate Gemini voice and
     to render an in-character sample script. */
  characterHint?: {
    description?: string;
    role?: string;
    gender?: 'male' | 'female' | 'neutral';
    ageRange?: 'child' | 'teen' | 'adult' | 'elderly';
    evidence?: string[];
    tone?: { warmth?: number; pace?: number; authority?: number; emotion?: number };
  };
}

export interface BaseVoiceSampleArgs {
  engine: TtsEngine;
  speakerName: string;
  /** Caller's currently-selected modelKey. The server re-maps to a
      compatible model when this doesn't route to `engine`. */
  modelKey: TtsModelKey;
  /** Optional sample text the server should speak. When omitted the
      server falls back to its canned RAW_SAMPLE_TEXT. Used by the
      profile-drawer preview affordance so the user can audition a
      candidate voice on a line of their choosing. */
  text?: string;
}

/* ── mock implementations ────────────────────────────────────────────── */

/* #7012 — a restore gives the damaged row its readable book back, under the snapshot's id. */
const MOCK_RESTORED_BOOK_ID = 'salt-ledger';
let mockDamagedBookRestored = false;

function withDamagedBookRestored(library: LibraryResponse): LibraryResponse {
  const restored = (b: LibraryBook): LibraryBook =>
    b.bookId !== MOCK_DAMAGED_ROW_ID
      ? b
      : {
          ...b,
          bookId: MOCK_RESTORED_BOOK_ID,
          idFromFolder: false,
          folder: undefined,
          status: 'complete',
          chapterCount: 2,
          completedChapters: 2,
          runtime: '40m',
        };
  return {
    authors: library.authors.map((a) => ({
      ...a,
      series: a.series.map((s) => ({ ...s, books: s.books.map(restored) })),
    })),
  };
}

export async function mockGetLibrary(): Promise<LibraryResponse> {
  await wait(120);
  if (DEMO_CAPTURE) return HOLLOW_TIDE_LIBRARY;
  const library = mockDamagedBookRestored ? withDamagedBookRestored(MOCK_LIBRARY) : MOCK_LIBRARY;
  if (!mockSampleLibraryEntry) return library;
  /* Inject the seeded sample as a standalone under a synthetic "Castwright"
     author so the library grid shows it without mutating the MOCK_LIBRARY const. */
  return {
    authors: [
      ...library.authors,
      {
        name: 'Castwright',
        series: [
          {
            name: 'Standalones',
            books: [mockSampleLibraryEntry],
          },
        ],
      },
    ],
  };
}

async function mockGetVoices(args?: { currentBookId?: string }): Promise<VoiceLibraryResponse> {
  await wait(80);
  if (DEMO_CAPTURE) {
    return args?.currentBookId === 'coalfall-commission' ? COALFALL_VOICES : HOLLOW_TIDE_VOICES;
  }
  return MOCK_VOICE_LIBRARY;
}

async function mockSetVoicePin(_voiceId: string, _pinned: boolean): Promise<void> {
  await wait(20);
}

async function mockGetBaseVoices(): Promise<{ voices: BaseVoice[] }> {
  await wait(40);
  return { voices: MOCK_BASE_VOICES };
}

/** #6259 — with a book named (scope `book` or none), `castVoices` holds its rows' voices after the
    write. */
export interface SetVoiceOverrideResponse {
  castVoices?: CastVoice[];
  /** Plan 317 — what happened to the linked characters. */
  followers?: ApiComponents['schemas']['VoiceFollowers'];
  /** #6391 — the pick was not made: answer with `series` and `seriesDigest`. */
  question?: PickQuestion;
  /** #6391 — nothing was written: ask, then send again with `confirmLastVoice`. */
  lastVoice?: LastVoice;
}

/** #6391 — the 409 `last_voice` as a result: nothing was written. Ask, then send the same
    request with `confirmLastVoice: true`. */
export interface LastVoiceAnswer {
  lastVoice: LastVoice;
}

function lastVoiceAnswer(body: {
  code?: string;
  books?: number;
  unreadable?: boolean;
}): LastVoiceAnswer | undefined {
  const { code, books, unreadable } = body;
  if (code !== 'last_voice' || books === undefined) return undefined;
  return { lastVoice: { books, ...(unreadable ? { unreadable } : {}) } };
}

/** Plan 317 — "whole series or only this book", asked about a pick on a linked character. */
export interface PickQuestion {
  message: string;
  seriesBooks: ApiComponents['schemas']['SeriesBookEntry'][];
  seriesDigest: string;
  /** The last answer was for a list that is out of date. */
  listChanged?: boolean;
}

/** The rows above `row` in its link chain, nearest first, in the mock's books. */
function mockLenders(row: Character): { book: BookStateResponse; row: Character }[] {
  const found: { book: BookStateResponse; row: Character }[] = [];
  const seen = new Set<Character>([row]);
  let link = row.matchedFrom;
  while (link?.bookId) {
    const { bookId, characterId } = link;
    const book = MOCK_BOOK_STATES.get(bookId);
    const above = book?.cast?.characters.find((c) => c.id === characterId);
    if (!book || !above || seen.has(above)) break;
    seen.add(above);
    found.push({ book, row: above });
    link = above.matchedFrom;
  }
  return found;
}

const mockWithPick = (c: Character, { engine, name }: BaseVoice): Character => ({
  ...c,
  ttsEngine: engine,
  overrideTtsVoices: { ...c.overrideTtsVoices, [engine]: { name } },
});

/* #6391 — the mock's mirror of server/src/routes/pick-question.ts: asks when a confirmed book
   above her does not play the pick, and on `all` writes those books. Her own row is written by
   the caller. Approximation: nobody is locked, kept apart or in another language. */
function mockPickQuestion(
  prev: BookStateResponse,
  characterId: string,
  pick: BaseVoice,
  opts: VoiceOverrideScope,
): PickQuestion | undefined {
  const row = prev.cast?.characters.find((c) => c.id === characterId);
  if (!row || opts.series === 'book') return undefined;
  const above = mockLenders(row);
  const plays = (c: Character) =>
    c.ttsEngine === pick.engine && c.overrideTtsVoices?.[pick.engine]?.name === pick.name;
  const differs = above.filter((a) => a.book.state.castConfirmed && !plays(a.row));
  if (!opts.series && differs.length === 0) return undefined;
  const seriesDigest = JSON.stringify(
    [{ book: prev, row }, ...above].map((a) => [
      a.book.state.bookId,
      a.book.state.castConfirmed,
      a.row.ttsEngine ?? null,
      a.row.overrideTtsVoices ?? null,
    ]),
  );
  if (opts.seriesDigest !== seriesDigest) {
    return {
      message: opts.series
        ? `The books changed while you were choosing, so the voice of "${row.name}" was not changed yet. Check the list again.`
        : `Choose "whole series" or "only this book" before the voice of "${row.name}" is changed.`,
      seriesBooks: above.map((a) => ({
        bookId: a.book.state.bookId,
        title: a.book.state.title,
        state: !a.book.state.castConfirmed ? 'not_confirmed' : plays(a.row) ? 'same' : 'differs',
        replaces: !plays(a.row) && a.row.overrideTtsVoices?.qwen?.name ? 'designed' : null,
        switchEngine: !!a.row.ttsEngine && a.row.ttsEngine !== pick.engine,
        borrows: false,
      })),
      seriesDigest,
      ...(opts.series ? { listChanged: true } : {}),
    };
  }
  for (const { book, row: lender } of differs) {
    MOCK_BOOK_STATES.set(book.state.bookId, {
      ...book,
      cast: {
        ...book.cast,
        characters: (book.cast?.characters ?? []).map((c) =>
          c.id === lender.id ? mockWithPick(c, pick) : c,
        ),
      },
    });
  }
  return undefined;
}

export async function mockSetVoiceOverride(
  voiceId: string,
  override: BaseVoice | null,
  opts?: VoiceOverrideScope,
): Promise<SetVoiceOverrideResponse> {
  await wait(20);
  const prev = opts?.bookId ? MOCK_BOOK_STATES.get(opts.bookId) : undefined;
  if (!prev?.cast) return {};
  const { bookId } = prev.state;
  /* #6391 — the question for a pick on a linked character, and its answers. */
  if (override && opts?.scope === 'book') {
    const asked = mockPickQuestion(prev, voiceId, override, opts);
    if (asked) return { question: asked };
  }
  const start = prev.cast.characters.find((c) => c.id === opts?.characterId);
  /* #6604 — "Not the same character" as the one the write starts at, on either row. */
  const apart = (a: Character, b: Character) =>
    !!a.notLinkedTo?.some((p) => p.bookId === bookId && p.characterId === b.id);
  const written = (c: Character) =>
    (opts?.scope === 'book' ? c.id : (c.voiceId ?? c.id)) === voiceId &&
    !(start && (apart(start, c) || apart(c, start)));
  /* #6391 -- an Auto that takes a last voice asks first. */
  if (!override && !opts?.confirmLastVoice) {
    const leaving = prev.cast.characters.filter(written);
    const lastVoice = mockLastVoice(leaving.map((c) => ({ bookId, characterId: c.id })));
    if (lastVoice) return { lastVoice };
  }
  const characters = prev.cast.characters.map((c) => {
    if (!written(c)) return c;
    if (!override) {
      const { bookId: fromBook, characterId: fromId } = c.matchedFrom ?? {};
      const linked = MOCK_BOOK_STATES.get(fromBook ?? '')?.cast?.characters.find(
        (o) => o.id === fromId,
      );
      if (!linked) return { ...c, overrideTtsVoices: undefined };
      /* Plan 317 -- a linked row is written only when the Auto starts at her, and then she takes
         the linked voice again. Her persona stays. */
      if (opts?.scope !== 'book' && c !== start) return c;
      return {
        ...c,
        ttsEngine: linked.ttsEngine,
        overrideTtsVoices: linked.overrideTtsVoices,
        voiceUuid: linked.voiceUuid,
      };
    }
    return mockWithPick(c, override);
  });
  MOCK_BOOK_STATES.set(prev.state.bookId, { ...prev, cast: { ...prev.cast, characters } });
  return { castVoices: characters };
}

async function mockSetVoiceOverrideLinked(
  _bookId: string,
  characterId: string,
  _override: BaseVoice | null,
  _opts?: { confirmLastVoice: true },
): Promise<LinkedOverrideResponse> {
  /* Single-book mock workspace — no series-mates to propagate to. Echo a
     benign success so the rebaseline approve round-trips under VITE_USE_MOCKS. */
  await wait(20);
  return { canonicalVoiceId: characterId, updated: [], failed: [] };
}

/* Mock Qwen voice design — returns a deterministic derived voiceId and a
   cache-style sample URL (matching the real route's shape, now that the
   audition IS the cached 12s sample) so the drawer's audition button
   round-trips under VITE_USE_MOCKS without a live sidecar. */
async function mockDesignQwenVoice(
  _bookId: string,
  characterId: string,
  { sampleVoiceId, modelKey, preview, emotion }: DesignQwenVoiceArgs,
): Promise<DesignQwenVoiceResponse> {
  await wait(120);
  const variantSuffix = emotion ? `__${emotion}` : '';
  const voiceId = `qwen-${characterId}${variantSuffix}${preview ? '-preview' : ''}`;
  const suffix = preview ? '-preview' : '';
  const previewUrl = `/audio/voices/${sampleVoiceId}-${modelKey}${suffix}-mock.mp3`;
  return { voiceId, previewUrl };
}

async function mockPromoteQwenVoice(
  _bookId: string,
  _characterId: string,
  { previewVoiceId, sampleVoiceId, modelKey }: PromoteQwenVoiceArgs,
): Promise<PromoteQwenVoiceResponse> {
  await wait(60);
  const voiceId = previewVoiceId.replace(/-preview$/, '');
  return { voiceId, url: `/audio/voices/${sampleVoiceId}-${modelKey}-mock.mp3` };
}

async function mockDiscardQwenPreview(
  _bookId: string,
  _characterId: string,
  _args: PromoteQwenVoiceArgs,
): Promise<void> {
  await wait(20);
}

export async function mockImportManuscript({ text, file, fileName }: UploadArgs): Promise<ImportResponse> {
  await wait(250);
  const effectiveName = fileName ?? file?.name ?? null;
  const effectiveText = text ?? '';
  const h1 = effectiveText.match(/^#\s+(.+)$/m);
  const stem = effectiveName?.replace(/\.[^.]+$/, '') ?? '';
  const m = /^(?<author>.+?)\s+-\s+(?<series>.+?)\s+(?<pos>\d+)\s+-\s+(?<title>.+)$/.exec(stem);
  let title = (h1 && h1[1].trim()) || m?.groups?.title || stem || 'Untitled manuscript';
  let series: string | null = m?.groups?.series ?? null;
  let seriesPosition: number | null = m?.groups?.pos ? parseInt(m.groups.pos, 10) : null;
  /* Bug B: mirror server-side parseSeriesFromTitle so e2e specs can
     exercise the "EPUB title carries the series in a parenthetical"
     path without a live server. Conservative parenthetical only. */
  let seriesFromTitle = false;
  if (!series && title) {
    const titleMatch =
      /^(?<title>.+?)\s*\((?<series>.+?)\s+(?:Book|#)\s*(?<pos>\d+(?:\.\d+)?)\)\s*$/i.exec(title);
    if (titleMatch?.groups) {
      title = titleMatch.groups.title!.trim();
      series = titleMatch.groups.series!.trim();
      seriesPosition = parseFloat(titleMatch.groups.pos!);
      seriesFromTitle = true;
    }
  }
  /* fs-41/fs-50 — mirror server-side language detection in mock mode so e2e
     specs exercise the server-driven confirm selector path without a live server.
     Cyrillic ratio ≥30% → Russian; otherwise English. */
  const mockSupportedLanguages = [
    { code: 'en', label: 'English' },
    { code: 'ru', label: 'Russian' },
  ];
  const cyrillicCount = (effectiveText.match(/[Ѐ-ӿ]/g) ?? []).length;
  const letterCount = (effectiveText.match(/\p{L}/gu) ?? []).length;
  const mockLanguage = letterCount > 0 && cyrillicCount / letterCount >= 0.3 ? 'ru' : 'en';
  /* #2254 notice A — mirrors MERGED_TURNS_DEGRADED (10) and TURN_IN_PARAGRAPH in
     server/src/analyzer/dialogue-structure/legibility.ts (source of truth), so e2e can
     seed the confirm-view merged-paragraph Heads-up without a server. */
  const tagRun = `(?:\\[(?:${AUDIO_TAGS.join('|')})\\]\\s*)*`;
  const turnInParagraph = new RegExp(`[.!?…:]\\s+${tagRun}(?:—|–|-)\\s+${tagRun}(?=\\p{Lu})`, 'gu');
  const mockParagraphsMerged =
    mockLanguage === 'ru' &&
    effectiveText
      .split('\n')
      .some((line) => (line.match(turnInParagraph) ?? []).length >= 10);
  const candidate = {
    format: (inferFormat(effectiveName ?? undefined) ?? 'markdown') as UploadResponse['format'],
    title,
    author: m?.groups?.author ?? null,
    series,
    seriesPosition,
    seriesFromTitle,
    sourceText: effectiveText,
    wordCount: effectiveText.trim().split(/\s+/).filter(Boolean).length,
    byteSize: file ? file.size : new Blob([effectiveText]).size,
    chapters: [
      { id: 1, title: 'Chapter 1', ...(mockParagraphsMerged ? { paragraphsMerged: true } : {}) },
    ],
    language: mockLanguage,
    languageSupported: true,
    languageFallback: false,
    supportedLanguages: mockSupportedLanguages,
  };
  return {
    tempId: 'imp_' + makeSecureUuid().slice(0, 8),
    /* Mock mode reads no zip, so every EPUB counts as carrying a cover. */
    hasEmbeddedCover: candidate.format === 'epub',
    candidate,
  };
}

/* In-memory mock backing store for book state, keyed by bookId. Patterns
   match MOCK_EXPORT_JOBS (below) — module-scoped so writes survive across
   calls within a session. Cleared by a full page reload, since mocks have
   no disk.

   Pre-seeded with the 'complete' books from `src/data/books.ts` so the
   Listen view + mini-player has chapters to render when the user clicks
   straight into a ready book under mocks (e.g. the e2e
   `listen-playback.spec.ts` walkthrough). Without the seed, mockGetBookState
   returned null → Layout's hydrate effect short-circuited → chapters slice
   stayed empty → Listen view rendered a disabled "Play from the start"
   button against an empty playlist. */
const MOCK_BOOK_STATES = new (class extends Map<string, BookStateResponse> {
  override set(bookId: string, state: BookStateResponse): this {
    if (MOCK_KEPT_CASTS.has(bookId)) mockStoreKeptCast(bookId, state.cast);
    return super.set(bookId, state);
  }
})();

/* #6391 — the mock has no disk, so a reload loses every cast change. A hand link has to survive
   one, so from a link on the two books' casts are mirrored in sessionStorage (this tab only). */
const MOCK_KEPT_CASTS_KEY = 'mock-kept-casts';
const MOCK_KEPT_CASTS = new Set<string>();

function mockReadKeptCasts(): Record<string, BookStateResponse['cast']> {
  try {
    return JSON.parse(globalThis.sessionStorage?.getItem(MOCK_KEPT_CASTS_KEY) ?? '{}');
  } catch {
    return {};
  }
}

function mockStoreKeptCast(bookId: string, cast: BookStateResponse['cast']): void {
  try {
    globalThis.sessionStorage?.setItem(
      MOCK_KEPT_CASTS_KEY,
      JSON.stringify({ ...mockReadKeptCasts(), [bookId]: cast }),
    );
  } catch {
    /* No storage: the mock forgets the link on a reload. */
  }
}

/* Only a seeded book comes back after a reload. */
function mockRestoreKeptCasts(): void {
  for (const [bookId, cast] of Object.entries(mockReadKeptCasts())) {
    const book = MOCK_BOOK_STATES.get(bookId);
    if (!book) continue;
    MOCK_KEPT_CASTS.add(bookId);
    MOCK_BOOK_STATES.set(bookId, { ...book, cast });
  }
}

/* Solway Bay — the 'complete' fixture book at src/data/books.ts.
   18 chapters, all rendered. Durations sum to roughly 11h 24m to match the
   library card's `runtime`. Slugs follow the `NN-kebab-title` convention
   the server uses (see scan.ts `slug()` helper). */
const SB_CHAPTERS: BookStateJson['chapters'] = [
  { id: 1, title: 'Arrival', slug: '01-arrival', duration: '38:24' },
  { id: 2, title: 'The Pier', slug: '02-the-pier', duration: '42:17' },
  { id: 3, title: 'Lights in the Window', slug: '03-lights-in-the-window', duration: '31:08' },
  { id: 4, title: 'A Letter from London', slug: '04-a-letter-from-london', duration: '36:55' },
  { id: 5, title: 'The Storm', slug: '05-the-storm', duration: '44:02' },
  { id: 6, title: 'Morning Tide', slug: '06-morning-tide', duration: '33:19' },
  { id: 7, title: 'The Keeper at Dusk', slug: '07-the-keeper-at-dusk', duration: '40:11' },
  { id: 8, title: 'A Boat in the Reeds', slug: '08-a-boat-in-the-reeds', duration: '37:45' },
  { id: 9, title: 'The Memorial', slug: '09-the-memorial', duration: '29:33' },
  { id: 10, title: 'Inheritance', slug: '10-inheritance', duration: '41:50' },
  { id: 11, title: "The Whaler's Wife", slug: '11-the-whalers-wife', duration: '35:22' },
  { id: 12, title: 'A Bell at Midnight', slug: '12-a-bell-at-midnight', duration: '32:48' },
  { id: 13, title: 'Crossing', slug: '13-crossing', duration: '38:17' },
  { id: 14, title: 'The Diary', slug: '14-the-diary', duration: '43:01' },
  { id: 15, title: 'Salt and Glass', slug: '15-salt-and-glass', duration: '36:09' },
  { id: 16, title: 'The Search', slug: '16-the-search', duration: '39:54' },
  { id: 17, title: 'Solway Bay', slug: '17-solway-bay', duration: '40:33' },
  { id: 18, title: 'Light Returning', slug: '18-light-returning', duration: '28:42' },
];

function buildSolwayBayMockState(): BookStateResponse {
  const now = new Date().toISOString();
  /* Plan 77 — seed each chapter with a deterministic mock LUFS payload so
     the listen-view report card has something to render under mocks. The
     spread mixes on-target (most), slight-drift (a couple), and off-target
     (one) chapters so the demo content exercises every badge colour. Two
     chapters intentionally carry `twoPass: false` to exercise the
     single-pass-degrades-to-neutral path, and one is left as `null` to
     prove the missing-sidecar fallback.

     plan 274 T6 — chapter 6 additionally carries `measurementSource:
     'loudnorm'` (a real fallback record, §1.10): the real ebur128
     re-measurement failed and the sidecar is holding loudnorm's
     self-reported figures, so it must render as untrusted even though
     `twoPass` reads true. Every OTHER chapter here is left with no
     `measurementSource` at all (a pre-change/grandfathered sidecar, Decision
     1 = A') so none of them changes appearance — this is the single
     deliberate addition this task makes to the demo corpus. */
  const target = -16;
  const driftPattern: Array<
    { deltaFromTarget: number; twoPass: boolean; measurementSource?: 'ebur128' | 'loudnorm' } | null
  > = [
    { deltaFromTarget: 0.1, twoPass: true },
    { deltaFromTarget: -1.2, twoPass: true },
    { deltaFromTarget: 0.4, twoPass: true },
    { deltaFromTarget: 2.6, twoPass: true },
    { deltaFromTarget: -0.5, twoPass: true },
    { deltaFromTarget: 0.0, twoPass: true, measurementSource: 'loudnorm' },
    { deltaFromTarget: -3.2, twoPass: true },
    { deltaFromTarget: 0.7, twoPass: true },
    { deltaFromTarget: 4.4, twoPass: true },
    { deltaFromTarget: -0.3, twoPass: true },
    { deltaFromTarget: 0.0, twoPass: false },
    { deltaFromTarget: -0.1, twoPass: true },
    { deltaFromTarget: 1.1, twoPass: true },
    null,
    { deltaFromTarget: 0.0, twoPass: false },
    { deltaFromTarget: -0.6, twoPass: true },
    { deltaFromTarget: 0.2, twoPass: true },
    { deltaFromTarget: 0.0, twoPass: true },
  ];
  const chapterLufs: Record<number, ChapterLoudness | null> = {};
  for (let i = 0; i < SB_CHAPTERS.length; i++) {
    const ch = SB_CHAPTERS[i];
    const pattern = driftPattern[i] ?? null;
    if (pattern === null) {
      chapterLufs[ch.id] = null;
      continue;
    }
    chapterLufs[ch.id] = {
      i: target + pattern.deltaFromTarget,
      lra: 7 + (i % 3),
      tp: -1.5 - (i % 2) * 0.4,
      target,
      twoPass: pattern.twoPass,
      measurementSource: pattern.measurementSource,
      measuredAt: new Date(Date.now() - (i + 1) * 36_000_000).toISOString(),
    };
  }
  return {
    state: {
      bookId: 'sb',
      manuscriptId: 'mns_sb',
      title: 'Solway Bay',
      author: 'Marin Vale',
      series: 'Northern Coast Trilogy',
      seriesPosition: 1,
      language: 'en',
      isStandalone: false,
      manuscriptFile: 'manuscript.epub',
      castConfirmed: true,
      chapters: SB_CHAPTERS,
      coverGradient: ['#6B6663', '#1A1A1A'],
      createdAt: now,
      updatedAt: now,
      narratorCredit: null,
      genre: null,
      publicationDate: null,
    },
    /* cast stays null so the existing voices-compare e2e spec's
       "Compare button disabled under mocks (cast slice empty)"
       assertion continues to hold. Listen view doesn't need cast to
       render the chapter playlist. */
    cast: null,
    manuscript: { wordCount: 82_400, format: 'epub' },
    /* Several manuscript-view e2e specs (script-review, detect-emotions,
       excluded-line, prosody-auto-trigger-guard) drive `sb`'s manuscript
       view and need real seeded sentences to select/reassign/exclude —
       reuse the same fixture the fresh-analysis flow (`ns`) serves via
       ANALYSIS_NORTHERN_STAR, so it goes through the normal
       hydrateFromBookState path rather than an empty manuscript. */
    manuscriptEdits: { sentences: initialSentences, mergedAwayKeys: [] },
    revisions: null,
    /* Every chapter is rendered (matches the library card's
       completedChapters: 18). hydrateFromBookState then flips each
       chapter row to state: 'done', which makes them appear as
       playable in the Listen view's playlist. */
    completedSlugs: SB_CHAPTERS.map((c) => c.slug),
    chapterCharacters: undefined,
    chapterLufs,
    changeLog: null,
    analysis: undefined,
  };
}

/* Northern Star — primary mock book referenced by mostly every test
   fixture (`ANALYSIS_NORTHERN_STAR`, profile-drawer specs, voice-mapping
   specs). Plan 60 (voice library global-tab compare) needs a non-null
   `cast` field so `api.getBookState('ns')` resolves the initial cast
   when the user kicks off Compare from the global `#/voices` tab. The
   rest of the response is minimal — only the fields the global-compare
   flow reads (cast) and a barebones `state` so type-narrowing doesn't
   surprise downstream callers if they bump into it. */
function buildNorthernStarMockState(): BookStateResponse {
  const now = new Date().toISOString();
  return {
    state: {
      bookId: 'ns',
      manuscriptId: 'mns_ns',
      title: 'The Northern Star',
      author: 'Marin Vale',
      series: 'Northern Coast Trilogy',
      seriesPosition: 2,
      language: 'en',
      isStandalone: false,
      manuscriptFile: 'manuscript.epub',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#3C194F', '#0F0E0D'],
      createdAt: now,
      updatedAt: now,
      narratorCredit: null,
      genre: null,
      publicationDate: null,
    },
    cast: { characters: initialCharacters },
    manuscript: { wordCount: 78_300, format: 'epub' },
    manuscriptEdits: null,
    revisions: null,
    completedSlugs: [],
    chapterCharacters: undefined,
    changeLog: null,
    analysis: undefined,
  };
}

/* Carrick's Compass — third Northern Coast Trilogy book. Plan 101 bug fix:
   hosts the cross-book duplicate partner "Eliza" (voice `v_eliza_cc`),
   which pairs with "Eliza Gray" (`v_eliza` in `ns`) on the shared Kore
   base voice. Unlike `sb` (cast: null), this book carries a NON-null cast
   so the duplicate-review modal can hydrate both sides, resolve their
   Characters, and enable the link/variant buttons. The cast contains the
   Eliza partner (resolves `v_eliza_cc` via voiceId) plus First Mate Greene
   (the existing `v_navigator` cc voice) so `findCharacterForVoice` lands a
   match on the foreign side. */
/* fe-15 — Carrick's Compass carries BOTH a non-null cast AND chapters its
   cast speaks in, so the profile-regen preview flow (change a voice →
   Regenerate this character → Preview → A/B player) is e2e-drivable under
   mocks. `eliza_cc` speaks in CH1/2/3 (CH1 is the preview sample, CH2/3 fan
   out on Approve); `greene` speaks in CH2/3/4. completedSlugs stays empty so
   the chapters hydrate `queued` and mockStreamGeneration can drive them. */
const CC_CHAPTERS: BookStateJson['chapters'] = [
  { id: 1, title: 'Casting Off', slug: '01-casting-off', duration: '34:12' },
  { id: 2, title: 'Dead Reckoning', slug: '02-dead-reckoning', duration: '41:55' },
  { id: 3, title: 'The Lee Shore', slug: '03-the-lee-shore', duration: '38:07' },
  { id: 4, title: 'Landfall', slug: '04-landfall', duration: '29:44' },
];

function buildCarricksCompassMockState(): BookStateResponse {
  const now = new Date().toISOString();
  return {
    state: {
      bookId: 'cc',
      manuscriptId: 'mns_cc',
      title: "Carrick's Compass",
      author: 'Marin Vale',
      series: 'Northern Coast Trilogy',
      seriesPosition: 3,
      language: 'en',
      isStandalone: false,
      manuscriptFile: 'manuscript.epub',
      castConfirmed: true,
      chapters: CC_CHAPTERS,
      coverGradient: ['#D4A04E', '#7B5A26'],
      createdAt: now,
      updatedAt: now,
      narratorCredit: null,
      genre: null,
      publicationDate: null,
    },
    cast: {
      characters: [
        {
          id: 'eliza_cc',
          name: 'Eliza',
          role: 'Returning stowaway',
          color: 'eliza',
          attributes: ['Female', 'Alto', 'Working-class London', '20s', 'Defiant'],
          voiceId: 'v_eliza_cc',
          voiceState: 'reused',
          description: 'The same Eliza, three books on — older, no less sharp.',
        },
        {
          id: 'greene',
          name: 'First Mate Greene',
          role: 'Navigator',
          color: 'halloran',
          attributes: ['Female', 'Mezzo', 'Irish', '40s', 'Pragmatic'],
          voiceId: 'v_navigator',
          voiceState: 'generated',
          description: 'Reads the coast by feel. Trusts the compass less than her gut.',
        },
      ],
    },
    manuscript: { wordCount: 91_200, format: 'epub' },
    manuscriptEdits: null,
    revisions: null,
    completedSlugs: [],
    chapterCharacters: {
      1: ['eliza_cc'],
      2: ['eliza_cc', 'greene'],
      3: ['eliza_cc', 'greene'],
      4: ['greene'],
    },
    changeLog: null,
    analysis: undefined,
  };
}

/* Seed the default fixtures. Called at module init AND from
   _resetMockBookStates so per-test resets restore the default surface. */
function seedDefaultMockBookStates(): void {
  MOCK_BOOK_STATES.set('sb', buildSolwayBayMockState());
  MOCK_BOOK_STATES.set('ns', buildNorthernStarMockState());
  MOCK_BOOK_STATES.set('cc', buildCarricksCompassMockState());
  resetMockRevisions();
  seedMockRevisions('sb', {
    state: { pending: [PENDING_REVISIONS[0]] },
    previousChapterIds: [3],
    liveChapterIds: SB_CHAPTERS.map((c) => c.id),
  });
}
seedDefaultMockBookStates();
mockRestoreKeptCasts();

/* ── Seeded sample overlay (Task 13) ───────────────────────────────────────
   mockLoadSample seeds the Coalfall Commission into these variables so the
   standard mock getters serve it under the canonical sample bookId without
   mutating the MOCK_LIBRARY const or the default MOCK_BOOK_STATES entries.
   _resetMockSample() clears both for test isolation (mirrors _resetMockTour). */
const SAMPLE_BOOK_ID = 'castwright__standalones__the-coalfall-commission';
let mockSampleLibraryEntry: LibraryBook | null = null;

export function _resetMockSample(): void {
  mockSampleLibraryEntry = null;
  MOCK_BOOK_STATES.delete(SAMPLE_BOOK_ID);
}

function emptyBookStateResponse(bookId: string): BookStateResponse {
  const now = new Date().toISOString();
  return {
    state: {
      bookId,
      manuscriptId: '',
      title: '',
      author: '',
      series: '',
      seriesPosition: null,
      isStandalone: false,
      manuscriptFile: '',
      castConfirmed: false,
      chapters: [],
      coverGradient: ['#ffd6c2', '#f3a8d0'],
      createdAt: now,
      updatedAt: now,
      narratorCredit: null,
      genre: null,
      publicationDate: null,
    },
    cast: null,
    manuscript: null,
    manuscriptEdits: null,
    revisions: null,
    completedSlugs: [],
    chapterCharacters: undefined,
    changeLog: null,
    analysis: undefined,
  };
}

/* Apply a slice-write the same way `server/src/routes/book-state.ts:312`
   does: `state` patch-merges over editorial fields; every other slice
   full-replaces the matching sub-slice. The mock doesn't need the
   server's folder-rename / chapter-title-refresh logic — it just owns
   the response shape the UI sees. */
function applyMockSliceWrite(prev: BookStateResponse, req: PutStateRequest): BookStateResponse {
  switch (req.slice) {
    case 'cast':
      return { ...prev, cast: req.patch as BookStateResponse['cast'] };
    case 'manuscript':
      return { ...prev, manuscriptEdits: req.patch as BookStateResponse['manuscriptEdits'] };
    case 'changeLog': {
      const events =
        (req.patch as { events?: ChangeLogEvent[] } | null | undefined)?.events ?? null;
      return { ...prev, changeLog: events };
    }
    case 'state': {
      const patch = (req.patch ?? {}) as Partial<BookStateJson>;
      const next: BookStateJson = {
        ...prev.state,
        castConfirmed: patch.castConfirmed ?? prev.state.castConfirmed,
        chapters: patch.chapters ?? prev.state.chapters,
        title: patch.title ?? prev.state.title,
        author: patch.author ?? prev.state.author,
        series: patch.series ?? prev.state.series,
        seriesPosition:
          patch.seriesPosition !== undefined ? patch.seriesPosition : prev.state.seriesPosition,
        isStandalone: patch.isStandalone ?? prev.state.isStandalone,
        narratorCredit:
          patch.narratorCredit !== undefined ? patch.narratorCredit : prev.state.narratorCredit,
        genre: patch.genre !== undefined ? patch.genre : prev.state.genre,
        publicationDate:
          patch.publicationDate !== undefined ? patch.publicationDate : prev.state.publicationDate,
        description: patch.description !== undefined ? patch.description : prev.state.description,
        notes: patch.notes !== undefined ? patch.notes : prev.state.notes,
        updatedAt: new Date().toISOString(),
      };
      return { ...prev, state: next };
    }
    default:
      return prev;
  }
}

/* Exported so api.mock-state.test.ts can hit the mock pair directly,
   bypassing the USE_MOCKS toggle (which the api module locks at import
   time — flipping the env in a test file is too late). */
/* Plan 289 — mock revision tokens. Opaque, so no hashing: the token is the
   book's edit epoch plus the JSON of the field's value. Only the mock's own
   reparse / replace rotate the epoch (the server's wiping writers); a file
   that was never written reads as `<absent-file>`. */
const MOCK_EDIT_EPOCHS = new Map<string, number>();
const MOCK_REVISION_FIELDS: Record<StateSlice, readonly string[]> = {
  state: [
    'castConfirmed',
    'title',
    'author',
    'series',
    'seriesPosition',
    'isStandalone',
    'narratorCredit',
    'genre',
    'publicationDate',
    'description',
    'notes',
    'audioFormat',
    'language',
    'tags',
    'prosodyEnabled',
    'prosodyAnnotated',
  ],
  cast: ['characters'],
  manuscript: ['sentences', 'mergedAwayKeys'],
  changeLog: ['events'],
};

function mockSliceContent(
  state: BookStateResponse,
  slice: StateSlice,
): Record<string, unknown> | null {
  switch (slice) {
    case 'state':
      return state.state as unknown as Record<string, unknown>;
    case 'cast':
      return state.cast;
    case 'manuscript':
      return state.manuscriptEdits as Record<string, unknown> | null;
    case 'changeLog':
      return state.changeLog ? { events: state.changeLog } : null;
  }
}

function mockSliceRevision(bookId: string, state: BookStateResponse, slice: StateSlice): SliceRevision {
  const epoch = MOCK_EDIT_EPOCHS.get(bookId) ?? 0;
  const content = mockSliceContent(state, slice);
  const out: SliceRevision = {};
  for (const f of MOCK_REVISION_FIELDS[slice]) {
    out[f] =
      content == null
        ? `${epoch}|<absent-file>`
        : `${epoch}|${content[f] === undefined ? '<absent-field>' : JSON.stringify(content[f])}`;
  }
  return out;
}

function mockSliceRevisions(bookId: string, state: BookStateResponse): Record<StateSlice, SliceRevision> {
  return {
    state: mockSliceRevision(bookId, state, 'state'),
    cast: mockSliceRevision(bookId, state, 'cast'),
    manuscript: mockSliceRevision(bookId, state, 'manuscript'),
    changeLog: mockSliceRevision(bookId, state, 'changeLog'),
  };
}

export async function mockGetBookState(
  bookId: string,
  signal?: AbortSignal,
): Promise<BookStateResponse | null> {
  signal?.throwIfAborted();
  /* e2e seam (#3519): a spec can hold one book's read open by setting
     `window.__castwrightMockBookStateHold[bookId]` to a promise before the app
     asks for that book, and resolving it to let the read land. Undefined in
     normal dev/prod. */
  const hold = (
    globalThis as unknown as { __castwrightMockBookStateHold?: Record<string, Promise<void>> }
  ).__castwrightMockBookStateHold?.[bookId];
  if (hold) await hold;
  await wait(60);
  signal?.throwIfAborted();
  const stored =
    DEMO_CAPTURE && HOLLOW_TIDE_BOOK_STATES.has(bookId)
      ? HOLLOW_TIDE_BOOK_STATES.get(bookId) ?? null
      : MOCK_BOOK_STATES.get(bookId) ?? null;
  const withRevisions = stored
    ? {
        ...mockWithSpeakers(stored),
        ...(hasMockRevisions(bookId) ? { revisions: getMockRevisions(bookId) } : {}),
        sliceRevisions: mockSliceRevisions(bookId, stored),
      }
    : stored;
  /* e2e seam: a spec can prime a book's prosodyAnnotated watermark via
     `page.addInitScript` BEFORE the app boots (mock PUTs never write it), so
     the open-time emotion re-run sees an explicit `false`. Undefined in
     normal dev/prod. */
  const seeded = (
    globalThis as unknown as { __SEED_PROSODY_ANNOTATED__?: Record<string, boolean> }
  ).__SEED_PROSODY_ANNOTATED__?.[bookId];
  const withProsody =
    withRevisions && seeded !== undefined
      ? { ...withRevisions, state: { ...withRevisions.state, prosodyAnnotated: seeded } }
      : withRevisions;
  /* e2e seam (#2254): a spec can prime a book's merged-paragraph chapter ids
     via `page.addInitScript` BEFORE the app boots. Undefined in normal
     dev/prod; with no entry for the book the key stays absent. */
  const seededMerged = (
    globalThis as unknown as { __SEED_PARAGRAPHS_MERGED__?: Record<string, number[]> }
  ).__SEED_PARAGRAPHS_MERGED__?.[bookId];
  return withProsody && seededMerged !== undefined
    ? { ...withProsody, paragraphsMergedChapters: seededMerged }
    : withProsody;
}

/* e2e seam (plan 291, #4031): every mock PUT, in order, exposed on
   `window.__castwrightMockCalls` so a spec can assert what was (and was not)
   written. Mock mode only: nothing else reaches `mockPutBookState`. */
const e2eCallLog: Array<{ name: 'putBookState'; bookId: string; req: PutStateRequest }> = [];
/* Recorded only under the e2e (and unit-test) mode, so `dev:mock` and the
   marketing capture never accumulate it. */
const RECORD_MOCK_CALLS = import.meta.env.MODE === 'e2e' || import.meta.env.MODE === 'test';

export async function mockPutBookState(
  bookId: string,
  req: PutStateRequest,
): Promise<PutStateResponse> {
  if (RECORD_MOCK_CALLS) {
    e2eCallLog.push({ name: 'putBookState', bookId, req: JSON.parse(JSON.stringify(req)) });
    (globalThis as unknown as { __castwrightMockCalls?: typeof e2eCallLog }).__castwrightMockCalls = e2eCallLog;
  }
  await wait(20);
  const prev = MOCK_BOOK_STATES.get(bookId) ?? emptyBookStateResponse(bookId);
  const next = applyMockSliceWrite(prev, req);
  const slice = req.slice;
  if (req.baseRevision && MOCK_REVISION_FIELDS[slice]) {
    /* Same rule as the server's staleFields: a field is stale when the base
       names it, the base differs from disk, and this write would change it. */
    const cur = mockSliceRevision(bookId, prev, slice);
    const after = mockSliceRevision(bookId, next, slice);
    const stale = Object.keys(after).filter(
      (f) =>
        req.baseRevision![f] !== undefined && req.baseRevision![f] !== cur[f] && after[f] !== cur[f],
    );
    if (stale.length > 0) {
      throw Object.assign(
        new Error(
          'Book state PUT failed (409): This book was changed elsewhere since your edit was made, so the edit was not saved.',
        ),
        { code: 'stale_revision', fields: stale },
      );
    }
  }
  MOCK_BOOK_STATES.set(bookId, next);
  return {
    revision: MOCK_REVISION_FIELDS[slice]
      ? mockSliceRevision(bookId, next, slice)
      : {},
  };
}

/** Test-only: drop the in-memory mock-state table and restore the
 *  default fixtures. Tests that want a truly empty store can call
 *  MOCK_BOOK_STATES.clear() directly (only the in-file specs in
 *  api.mock-state.test.ts do this today).
 *  Also resets the sample overlay so the two always travel together —
 *  a stale mockSampleLibraryEntry would re-add the sample book's entry
 *  to the library response even after a full book-states reset. */
export function _resetMockBookStates(): void {
  MOCK_KEPT_CASTS.clear();
  globalThis.sessionStorage?.removeItem(MOCK_KEPT_CASTS_KEY);
  MOCK_BOOK_STATES.clear();
  MOCK_EDIT_EPOCHS.clear();
  MOCK_SEPARATED_UUIDS.clear();
  seedDefaultMockBookStates();
  // Coupled reset: sample overlay must clear whenever the state table does.
  _resetMockSample();
}

/* Plan 47 — listen-progress mocks. Module-scope Map so a PUT-then-GET
   round-trips inside a single mock-mode session. Reset for tests via
   _resetMockListenProgress (api.mock-state.test.ts can call this when
   it wants a clean slate). */
const MOCK_LISTEN_PROGRESS = new Map<string, ListenProgress>();

export async function mockGetListenProgress(bookId: string): Promise<ListenProgress | null> {
  await wait(15);
  if (DEMO_CAPTURE) return HOLLOW_TIDE_LISTEN_PROGRESS.get(bookId) ?? null;
  const fromMap = MOCK_LISTEN_PROGRESS.get(bookId);
  if (fromMap) return fromMap;
  /* e2e seam: a spec can prime a bookmark via `page.addInitScript` BEFORE
     the app boots, so the very first layout hydrate reads it — deterministic,
     no post-navigation dispatch race. Undefined in normal dev/prod. */
  const seeded = (
    globalThis as unknown as { __SEED_LISTEN_PROGRESS__?: Record<string, ListenProgress> }
  ).__SEED_LISTEN_PROGRESS__?.[bookId];
  return seeded ?? null;
}

export async function mockPutListenProgress(
  bookId: string,
  args: {
    chapterId: number;
    currentSec: number;
    playbackRate?: number;
    markers?: ListenProgressMarker[];
  },
): Promise<ListenProgress> {
  await wait(15);
  const record: ListenProgress = {
    chapterId: args.chapterId,
    currentSec: args.currentSec,
    updatedAt: new Date().toISOString(),
    ...(args.playbackRate !== undefined ? { playbackRate: args.playbackRate } : {}),
    ...(args.markers !== undefined ? { markers: args.markers } : {}),
  };
  MOCK_LISTEN_PROGRESS.set(bookId, record);
  return record;
}

export function _resetMockListenProgress(): void {
  MOCK_LISTEN_PROGRESS.clear();
}

/* fs-15/fs-16 — listen-stats mocks. Keyed by bookId; each entry mirrors
   the on-disk listen-stats.json schema. Module-scope so PUT-then-GET
   round-trips within a single mock session. Reset via _resetMockListenStats. */
export interface ListenStatsPutBody {
  sessionId: string;
  days: { date: string; seconds: number }[];
}

type MockListenStatsFile = {
  schema: 1;
  perDay: { date: string; sessions: { sessionId: string; seconds: number }[] }[];
};

const MOCK_LISTEN_STATS = new Map<string, MockListenStatsFile>();

export async function mockPutListenStats(
  bookId: string,
  body: ListenStatsPutBody,
): Promise<MockListenStatsFile> {
  await wait(15);
  const file: MockListenStatsFile = MOCK_LISTEN_STATS.get(bookId) ?? {
    schema: 1,
    perDay: [],
  };
  for (const { date, seconds } of body.days) {
    let day = file.perDay.find((d) => d.date === date);
    if (!day) {
      day = { date, sessions: [] };
      file.perDay.push(day);
    }
    const slot = day.sessions.find((s) => s.sessionId === body.sessionId);
    if (slot) {
      slot.seconds = Math.max(slot.seconds, seconds);
    } else {
      day.sessions.push({ sessionId: body.sessionId, seconds });
    }
  }
  MOCK_LISTEN_STATS.set(bookId, file);
  return file;
}

export async function mockGetLibraryStats() {
  await wait(15);
  const seeded = (globalThis as unknown as { __SEED_LIBRARY_STATS__?: LibraryStats })
    .__SEED_LIBRARY_STATS__;
  if (seeded) return seeded;
  let totalListenedSec = 0;
  const byDayMap = new Map<string, number>();
  for (const file of MOCK_LISTEN_STATS.values()) {
    for (const d of file.perDay) {
      for (const s of d.sessions) {
        totalListenedSec += s.seconds;
        byDayMap.set(d.date, (byDayMap.get(d.date) ?? 0) + s.seconds);
      }
    }
  }
  return {
    totalListenedSec,
    booksFinished: 0,
    perBook: [],
    perSeries: [],
    byDay: [...byDayMap.entries()]
      .map(([date, seconds]) => ({ date, seconds }))
      .sort((a, b) => (a.date < b.date ? -1 : 1)),
  };
}

export async function mockGetContinueListening() {
  await wait(15);
  // Marketing capture: pose the rail from our manuscripts. Fresh copies, since
  // the slice's hydrate freezes its payload via Immer.
  if (DEMO_CAPTURE) return HOLLOW_TIDE_CONTINUE.map((x) => ({ ...x }));
  const seeded = (globalThis as unknown as { __SEED_CONTINUE__?: ContinueListeningItem[] })
    .__SEED_CONTINUE__;
  return seeded ?? [];
}

/* fs-15 shelf controls — mock mirror. Marking a book finished or hiding it
   prunes the seeded shelf so a refetch reflects the removal; clearing a flag
   is a no-op on the seed. */
export async function mockSetShelfStatus(
  bookId: string,
  body: ShelfStatusArgs,
): Promise<ListenProgress> {
  await wait(15);
  const g = globalThis as unknown as { __SEED_CONTINUE__?: ContinueListeningItem[] };
  if ((body.finished || body.hidden) && Array.isArray(g.__SEED_CONTINUE__)) {
    g.__SEED_CONTINUE__ = g.__SEED_CONTINUE__.filter((x) => x.bookId !== bookId);
  }
  return { chapterId: 0, currentSec: 0, updatedAt: new Date().toISOString(), ...body };
}

export function _resetMockListenStats(): void {
  MOCK_LISTEN_STATS.clear();
}

async function mockConfirmBook(body: ConfirmBookRequest): Promise<ConfirmBookResponse> {
  await wait(180);
  const bookId = `${body.author.toLowerCase().replace(/[^a-z0-9]+/g, '-')}__${body.isStandalone ? 'standalones' : body.series.toLowerCase().replace(/[^a-z0-9]+/g, '-')}__${body.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  return {
    bookId,
    manuscriptId: 'mns_' + makeSecureUuid().slice(0, 8),
    title: body.title,
    author: body.author,
    series: body.isStandalone ? 'Standalones' : body.series,
    seriesPosition: body.isStandalone ? null : body.seriesPosition,
    isStandalone: body.isStandalone,
    /* As the server: a chosen cover is written now; `auto` arrives later. */
    coverImageUrl: body.cover && body.cover.kind !== 'auto' ? mockStagedCover : null,
    format: 'markdown',
    wordCount: 0,
    byteSize: 0,
    uploadedAt: new Date().toISOString(),
    sourceText: '',
    paths: { bookDir: '(mock)', manuscript: '(mock)', dotAudiobook: '(mock)' },
  };
}

async function mockUploadManuscript({
  text,
  file,
  fileName,
  format,
}: UploadArgs): Promise<UploadResponse> {
  await wait(350);
  const effectiveName = fileName ?? file?.name;
  const effectiveText = text ?? '';
  const h1 = effectiveText.match(/^#\s+(.+)$/m);
  const title =
    (h1 && h1[1].trim()) ||
    (effectiveName ? effectiveName.replace(/\.[^.]+$/, '') : 'Untitled manuscript');
  return {
    manuscriptId: 'mns_' + makeSecureUuid().slice(0, 8),
    format: format || inferFormat(effectiveName) || 'markdown',
    title,
    wordCount: effectiveText.trim().split(/\s+/).filter(Boolean).length,
    byteSize: file ? file.size : new Blob([effectiveText]).size,
    uploadedAt: new Date().toISOString(),
    sourceText: effectiveText,
  };
}

/* Plan 291 (#4031) — the books whose mock analysis run is in flight, and the
   run itself keyed by manuscript. `mockGetBookBusy` answers `['analysis']` for
   a book in the set; a second `mockAnalyseManuscript` for a manuscript whose run
   is live attaches to it (the real server's subscribe path) and never starts a
   second run. */
const MOCK_RUNNING_ANALYSIS = new Set<{ bookId: string }>();
const MOCK_ANALYSIS_RUNS = new Map<
  string,
  { subs: Set<AnalyseOpts>; promise: Promise<AnalyseResponse> }
>();

export function mockAnalyseManuscript(
  manuscriptId: string,
  opts: AnalyseOpts = {},
): Promise<AnalyseResponse> {
  const live = MOCK_ANALYSIS_RUNS.get(manuscriptId);
  if (live) {
    live.subs.add(opts);
    return live.promise;
  }
  /* The demo capture freezes every call on its pose; nothing to attach to. */
  if (DEMO_CAPTURE) return runMockAnalysis(manuscriptId, new Set([opts]));
  const subs = new Set<AnalyseOpts>([opts]);
  /* Cleared by this run's own token, so an older run ending never clears a
     newer run's registration of the same book. */
  const token = { bookId: ANALYSIS_NORTHERN_STAR.bookId };
  MOCK_RUNNING_ANALYSIS.add(token);
  const promise = runMockAnalysis(manuscriptId, subs).finally(() => {
    MOCK_ANALYSIS_RUNS.delete(manuscriptId);
    MOCK_RUNNING_ANALYSIS.delete(token);
  });
  MOCK_ANALYSIS_RUNS.set(manuscriptId, { subs, promise });
  return promise;
}

/* e2e seam (#6868): with `window.__castwrightMockDamagedVoices = []` the book's saved voices are
   damaged. A run without the user's choice then ends as the server's does; one with it repairs the
   book (the server keeps the file aside), and every start records the flag it was sent. */
function mockRefuseDamagedVoices(opts: AnalyseOpts): void {
  const seam = globalThis as unknown as { __castwrightMockDamagedVoices?: unknown[] };
  const starts = seam.__castwrightMockDamagedVoices;
  if (!starts) return;
  const allowed = starts.includes(true);
  starts.push(opts.analyseWithoutSavedVoices);
  if (allowed || opts.analyseWithoutSavedVoices === true) return;
  throw new AnalysisError(
    "This book's saved voices are damaged, so the analysis stopped and left the damaged file as it was.",
    'saved-voices-damaged',
    undefined,
    undefined,
    undefined,
    'If you have a full backup (.zip) of this book, choose "Import portable bundle" in the library: the book comes back beside this one, with the voices in the backup. Or choose "Analyse without the saved voices" on the analysis screen: the characters then get new voices, and the damaged file is kept.',
  );
}

async function runMockAnalysis(
  manuscriptId: string,
  subs: Set<AnalyseOpts>,
): Promise<AnalyseResponse> {
  const each = (fn: (o: AnalyseOpts) => void) => subs.forEach(fn);
  if (DEMO_CAPTURE) {
    const p = HOLLOW_TIDE_POSED.analysing;
    /* `phaseModels` is the catch-up replay shape (#5156): it names the model of
       every phase up to `phaseId`, so the already-passed Detecting-characters
       card reads its model instead of "Starting…" (#5314). */
    each((o) =>
      o.onPhase?.({
        phaseId: p.phaseId,
        progress: p.phaseProgress,
        model: p.model,
        phaseModels: { 0: p.model, 1: p.model },
        live: p.live,
      }),
    );
    // Freeze on the analysing screen: never resolve, never advance.
    return new Promise<never>(() => {});
  }
  for (const o of subs) mockRefuseDamagedVoices(o);
  const res = ANALYSIS_NORTHERN_STAR;
  let heartbeatEmitted = false;
  /* Roster frames: Phase 0 grows the cast in thirds (a third at 40% progress, two
     thirds at 70%, the whole roster when the phase ends), as the real stream's
     `cast-update` does, so the client's live-roster path runs end to end. */
  const rosterFrames = [0.4, 0.7, 1];
  let rosterEmitted = 0;
  for (const ph of res.phaseTimings) {
    const start = Date.now();
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        const progress = Math.min(1, (Date.now() - start) / ph.durationMs);
        /* Emit the server-resolved model on every phase tick so the chip
           can mirror it. The mock uses qwen3.5:9b to exercise the
           "server ran a different model than the UI default" path that
           the e2e spec asserts in analysing-multi-model.spec.ts.
           Phase 0 emits a three-stage live payload (40–70% progress) to
           exercise the per-chapter section sub-bar AND sentence-mode
           headline (inSentenceMode). sentencesDone never decreases across
           the three sub-ranges (0→1→2 sections done; 6→60→65 sentences). */
        let live: AnalysisLiveInfo | undefined;
        if (ph.id === 0 && progress >= 0.4 && progress < 0.7) {
          const elapsedMs = Math.round(progress * ph.durationMs);
          const estMs = ph.durationMs;
          let chapter: AnalysisLiveChapter;
          if (progress < 0.5) {
            // tick 1 — section 1 in-flight: committed 0, marker 6
            chapter = {
              chapterIndex: 1, chapterTitle: 'Chapter 1', elapsedMs, estMs,
              sectionsDone: 0, sectionsTotal: 5,
              sentencesDone: 6, sentencesTotal: 120, inSentenceMode: true,
            };
          } else if (progress < 0.6) {
            // tick 2 — section 1 done: committed 60
            chapter = {
              chapterIndex: 1, chapterTitle: 'Chapter 1', elapsedMs, estMs,
              sectionsDone: 1, sectionsTotal: 5,
              sentencesDone: 60, sentencesTotal: 120, inSentenceMode: true,
            };
          } else {
            // tick 3 — section 2 in-flight: committed 60 + marker 5 = 65 (never < 60)
            chapter = {
              chapterIndex: 1, chapterTitle: 'Chapter 1', elapsedMs, estMs,
              sectionsDone: 2, sectionsTotal: 5,
              sentencesDone: 65, sentencesTotal: 120, inSentenceMode: true,
            };
          }
          live = { totalChapters: 2, chapters: [chapter] };
          /* Emit a single heartbeat (with chars/s > 0) to exercise the
             HeartbeatRow speed pulse alongside the sentence headline. */
          if (!heartbeatEmitted) {
            heartbeatEmitted = true;
            each((o) =>
              o.onHeartbeat?.({
                phaseId: 0, receivedBytes: 4096, charsPerSec: 320,
                elapsedMs, sinceLastChunkMs: 0, chapterIndex: 1,
              }),
            );
          }
        }
        each((o) => o.onPhase?.({ phaseId: ph.id, progress, model: 'qwen3.5:9b', live }));
        if (ph.id === 0) {
          while (rosterEmitted < rosterFrames.length && progress >= rosterFrames[rosterEmitted]) {
            const n = Math.ceil(res.characters.length * rosterFrames[rosterEmitted]);
            const characters = res.characters.slice(0, n);
            each((o) => o.onCastUpdate?.({ characters }));
            rosterEmitted += 1;
          }
        }
        if (progress >= 1) {
          clearInterval(t);
          resolve();
        }
      }, 60);
    });
  }
  /* e2e seam: a spec holds the finished run open (busy still `['analysis']`)
     by setting `window.__castwrightMockAnalysisHold` to a promise before it
     starts the analysis, then resolves that promise when it wants the run to
     end. Undefined in normal dev/prod. */
  await (globalThis as unknown as { __castwrightMockAnalysisHold?: Promise<void> })
    .__castwrightMockAnalysisHold;
  /* The real server mints the manuscript id once at confirm and writes it to
     state.json, so the analysed book's state always reports the id the
     client holds. The mock resolves every upload to the one fixture book,
     so stamp the id it was analysed under onto that book's state. */
  const analysed = MOCK_BOOK_STATES.get(res.bookId);
  if (analysed) {
    MOCK_BOOK_STATES.set(res.bookId, { ...analysed, state: { ...analysed.state, manuscriptId } });
  }
  return {
    bookId: res.bookId,
    manuscriptId,
    title: res.title,
    phaseTimings: res.phaseTimings.map((p) => ({
      id: p.id,
      label: p.label,
      duration: p.durationMs,
    })),
    characters: res.characters,
    chapters: res.chapters,
    sentences: res.sentences,
    libraryMatches: res.libraryMatches,
  };
}

async function mockMatchVoices({ bookId, characters }: MatchArgs): Promise<VoiceMatchResponse> {
  await wait(450);
  const matches: VoiceMatchResponse['matches'] = (characters || []).map((c) => {
    const factors = MATCH_FACTORS[c.id] || [];
    if (!c.matchedFrom || !factors.length || !c.voiceId) {
      return { characterId: c.id, candidates: [] };
    }
    return {
      characterId: c.id,
      candidates: [
        {
          voiceId: c.voiceId,
          fromBookId: c.matchedFrom.bookId ?? '',
          fromBookTitle: c.matchedFrom.bookTitle ?? '',
          fromCharacterId: c.matchedFrom.characterId ?? c.id,
          score: c.matchedFrom.confidence ?? 0,
          factors: factors.map((f) => ({
            id: f.id,
            label: f.label,
            score: f.score,
            detail: f.detail,
          })),
        },
      ],
    };
  });
  return { bookId, matches };
}

/* Wrap an onTick callback so a thrown reducer (or any downstream listener)
   doesn't propagate out of the stream wrapper as an unhandled rejection.
   Without this, a reducer crash from a malformed tick bubbles into React's
   error path and — with no app-level boundary — looks to the user like a
   page reload. Logged so regressions are still visible in DevTools. */
function safeOnTick(onTick: StreamArgs['onTick']): StreamArgs['onTick'] {
  return (ev) => {
    try {
      onTick(ev);
    } catch (e) {
      console.error('[api] onTick listener threw, swallowing to avoid app crash:', e);
    }
  };
}

/* The server reads `completedSlugs` from the audio on disk, so a later
   book-state read has to show a chapter the mock has rendered. */
function mockMarkRendered(bookId: string, chapterId: number): void {
  const prev = MOCK_BOOK_STATES.get(bookId);
  const slug = prev?.state.chapters.find((c) => c.id === chapterId)?.slug;
  if (!prev || !slug || prev.completedSlugs.includes(slug)) return;
  MOCK_BOOK_STATES.set(bookId, { ...prev, completedSlugs: [...prev.completedSlugs, slug] });
}

/* The requested chapters of the mock's own copy of the book, as queued rows. */
function mockStoredRows(
  bookId: string,
  chapterIds: number[] | undefined,
): ReturnType<NonNullable<StreamArgs['getChapters']>> {
  return (MOCK_BOOK_STATES.get(bookId)?.state.chapters ?? [])
    .filter((c) => !c.excluded && chapterIds?.includes(c.id))
    .map((c) => ({
      id: c.id,
      title: c.title,
      duration: c.duration,
      state: 'queued' as const,
      progress: 0,
      characters: {},
    }));
}

/* The server takes who speaks in each chapter from the saved manuscript. */
function mockWithSpeakers(res: BookStateResponse): BookStateResponse {
  const sentences = res.manuscriptEdits?.sentences;
  if (!sentences?.length) return res;
  const byChapter: Record<number, string[]> = {};
  for (const s of sentences) {
    const ids = (byChapter[s.chapterId] ??= []);
    if (!ids.includes(s.characterId)) ids.push(s.characterId);
  }
  return { ...res, chapterCharacters: byChapter };
}

export function mockStreamGeneration({
  bookId,
  chapterIds,
  review,
  getChapters,
  holdsBook,
  onTick: rawOnTick,
  mockGenConcurrency,
}: StreamArgs): () => void {
  const onTick = safeOnTick(rawOnTick);
  if (DEMO_CAPTURE) {
    const g = HOLLOW_TIDE_POSED.generating;
    // One in-flight chapter at ~60%; the 7 completed chapters come from the
    // book-state completedSlugs already hydrated into the queue.
    onTick({
      type: 'progress',
      chapterId: g.chapterId,
      characterId: null,
      progress: 0.6,
      currentLine: 360,
      totalLines: 600,
    });
    return () => {};
  }
  /* Mock the real server's parallel-chapter SSE cadence (plan 87 archive,
     `GEN_WORKERS`, default 1). The server keeps K chapters
     in-flight on a bounded worker pool, so progress / chapter_complete
     events for multiple chapters interleave on the wire — each keyed by
     `chapterId`. Three behaviours that matter:

     1. K-wide in-flight set: every tick advances every chapter that is
        currently `in_progress` and emits a `progress` or `chapter_complete`
        event keyed by that chapter's id. The serial-loop assumption
        (singular `active`) was the gap plan 87 broke server-side and the
        reason the parallel SSE orchestration was only server-vitest-pinned,
        not browser-e2e-pinned.
     2. Auto-promote on completion: when an in-flight chapter crosses
        progress >= 1 (chapter_complete), pull the next queued chapter into
        the set in the SAME tick with its initial 0.01 progress event so
        the K-wide capacity stays saturated. Without this, the heartbeat
        goes cold between chapter N's complete and chapter N+1's first
        progress event and the stall banner pops up while the queue still
        has work.
     3. Cycle characters: rotate the active character per chapter every
        few ticks so the per-character `in_progress` pill walks through
        the cast and the active-speaker caption updates.

     `mockGenConcurrency` (default 1) caps the in-flight set width and
     mirrors `GEN_WORKERS` on the server. Browser-level e2e
     specs can seed `window.__mockGenConcurrency` to force the value
     deterministically without re-plumbing the middleware. */
  const requestedK =
    mockGenConcurrency ??
    (typeof window !== 'undefined'
      ? (window as unknown as { __mockGenConcurrency?: number }).__mockGenConcurrency
      : undefined) ??
    1;
  const targetK = Math.max(1, Math.floor(requestedK));
  /* Plan 286 (Task 11) — a single-chapter A/B review intent names its one
     chapter; only that chapter's completion is asked about review. */
  const reviewChapterId = review && chapterIds?.length === 1 ? chapterIds[0] : null;

  /* The server renders its own copy of the book, whatever the page shows. While
     the page shows another book, advance the last rows seen of this one. */
  let ownRows: ReturnType<NonNullable<StreamArgs['getChapters']>> = [];

  const tick = () => {
    const elsewhere = holdsBook?.() === false;
    /* A stream opened while another book is open has seen no rows of its own. */
    if (elsewhere && ownRows.length === 0) ownRows = mockStoredRows(bookId, chapterIds);
    const away = elsewhere && ownRows.length > 0;
    const rows = away ? ownRows : (getChapters?.() ?? []);
    if (holdsBook?.()) {
      ownRows = rows.filter((c) => chapterIds?.includes(c.id)).map((c) => ({ ...c }));
    }
    /* The server renders only what was asked for. With more than one worker the
       mock stands in for the other streams too, so it takes any queued row. */
    const chapters =
      targetK === 1 && chapterIds?.length ? rows.filter((c) => chapterIds.includes(c.id)) : rows;
    const inFlight = chapters.filter((c) => c.state === 'in_progress');
    const queued = chapters.filter((c) => c.state === 'queued');

    /* #6420 — e2e knob: fail this stream's in-flight chapter, once, in the
       server's order (queue_paused for a storm, chapter_failed, idle). */
    const win = window as unknown as {
      __mockGenFailure?: Pick<
        Parameters<StreamArgs['onTick']>[0],
        'errorCode' | 'errorReason' | 'remediation'
      >;
    };
    const failure = win.__mockGenFailure;
    const failed = failure && inFlight.find((c) => chapterIds?.includes(c.id));
    if (failure && failed) {
      delete win.__mockGenFailure;
      if (failure.errorCode === 'recycle-storm') {
        mockQueueRequest('/api/queue/pause', { method: 'POST', body: '{"paused":true}' });
        onTick({ type: 'queue_paused', errorCode: 'recycle-storm' });
      }
      onTick({ type: 'chapter_failed', chapterId: failed.id, ...failure });
      onTick({ type: 'idle' });
      clearInterval(handle);
      return;
    }

    if (inFlight.length === 0 && queued.length === 0) {
      onTick({ type: 'idle' });
      return;
    }

    /* Advance every chapter currently in-flight. Track which ones complete
       on this tick so we can backfill the K-wide set from `queued` in the
       same tick. */
    let completedThisTick = 0;
    for (const active of inFlight) {
      const totalLines = active.totalLines || 600;
      const nextProgress = Math.min(1, (active.progress || 0) + 0.02);
      const currentLine = Math.round(totalLines * nextProgress);
      const cast = Object.keys(active.characters).filter((k) => active.characters[k] !== 'skipped');
      const characterId =
        cast.length > 0
          ? cast[Math.min(cast.length - 1, Math.floor(nextProgress * cast.length))]
          : null;
      if (nextProgress >= 1) completedThisTick += 1;
      /* Mirror the real server's contract: chapter_complete carries
         `durationSec` so the Listen row updates without waiting on the
         (mock-omitted) chapter_assembling tick. Re-uses the chapter's
         pre-canned duration when present; falls back to a synthetic
         ~5 s-per-line value otherwise. */
      const isComplete = nextProgress >= 1;
      if (away) Object.assign(active, { progress: nextProgress, state: isComplete ? 'done' : 'in_progress' });
      if (isComplete) mockMarkRendered(bookId, active.id);
      const mockDurationSec =
        active.duration && active.duration !== '00:00'
          ? parseDuration(active.duration)
          : totalLines * 5;
      /* Plan 286 (Task 11) — mirror the server's parity contract (Task 27):
         the reviewed chapter's completion is asked about review and stamped
         `reviewChapter`; every other completion reports `reviewOutcome: 'none'`
         with no `reviewChapter` key, the same as a real finalize with
         `review: null`. */
      let reviewFields: { reviewChapter?: true; reviewOutcome?: ReviewOutcome; revisionId?: string } = {};
      if (isComplete) {
        if (active.id === reviewChapterId) {
          const recorded = mockRecordRender(bookId, active.id, {
            ...review!,
            oldDuration: active.duration,
            newDuration: active.duration,
          });
          /* #5396 -- like the server, name the recorded entry on the frame. */
          const recordedId = recorded ? getMockRevisions(bookId).pending.find((p) => p.chapterId === active.id)?.id : undefined;
          reviewFields = { reviewChapter: true, reviewOutcome: recorded ? 'recorded' : 'none', ...(recordedId ? { revisionId: recordedId } : {}) };
        } else {
          mockRecordRender(bookId, active.id, null);
          reviewFields = { reviewOutcome: 'none' };
        }
      }
      onTick({
        type: isComplete ? 'chapter_complete' : 'progress',
        chapterId: active.id,
        characterId,
        progress: nextProgress,
        currentLine,
        totalLines,
        ...(isComplete ? { durationSec: mockDurationSec } : {}),
        ...reviewFields,
      });
    }

    /* Backfill the in-flight set up to K. Two paths land here:
       1. Cold start: nothing was in-flight (`inFlight.length === 0`), pull
          min(K, queued.length) chapters in.
       2. Steady state: a chapter completed this tick, pull `completedThisTick`
          replacements in (still capped by remaining queue).
       Both paths emit an initial 0.01 `progress` event per pulled chapter,
       interleaved with the in-flight ticks already emitted above. */
    const stillInFlight = inFlight.length - completedThisTick;
    const slotsToFill = Math.max(0, targetK - stillInFlight);
    const toPromote = queued.slice(0, Math.min(slotsToFill, queued.length));
    for (const nextUp of toPromote) {
      if (away) nextUp.state = 'in_progress';
      onTick({
        type: 'progress',
        chapterId: nextUp.id,
        characterId: null,
        progress: 0.01,
        currentLine: 0,
        totalLines: nextUp.totalLines || 600,
      });
    }
  };
  const handle = setInterval(tick, 1200);
  return () => clearInterval(handle);
}

/* fs-26 mock — emits the start → assembling → complete arc synchronously so
   mock-mode (e2e / unit) drives the splice flow without a backend. */
async function mockStreamSplice({
  bookId,
  chapterId,
  mode,
  characterId,
  onTick,
}: SpliceArgs): Promise<void> {
  /* Plan 286 (Task 11) — e2e specs tune the delay via
     `window.__mockSpliceDelayMs` (character-splice.spec.ts leaves a book
     mid-splice to exercise the cross-book "Fix audio" race). */
  const delayMs =
    (typeof window !== 'undefined'
      ? (window as unknown as { __mockSpliceDelayMs?: number }).__mockSpliceDelayMs
      : undefined) ?? 80;
  onTick({ type: 'splice_start', chapterId, mode, characterId });
  await wait(delayMs);
  onTick({ type: 'chapter_assembling', chapterId, progress: 0.99 });
  await wait(delayMs);
  /* A splice always has audio (it operates on an existing take), so the
     chapter is treated as live regardless of the mock store's own record. */
  const cast = MOCK_BOOK_STATES.get(bookId)?.cast?.characters;
  const firstName = (cast?.find((c) => c.id === characterId)?.name ?? characterId).split(' ')[0];
  const triggeredBy = `${mode === 'remix' ? 'Loudness fix' : 'Re-record'} (${firstName})`;
  mockRecordRender(bookId, chapterId, { characterId, triggeredBy }, { assumeLive: true });
  onTick({
    type: 'splice_complete',
    chapterId,
    characterId,
    mode,
    durationSec: 120,
    segmentCount: 1,
    hasPreviousAudio: true,
    reviewOutcome: 'recorded',
  });
}

/* Plan 179 mock — emits the scan → repair → complete arc so mock-mode (e2e /
   unit) drives the QA-repair flow without a backend.

   The `warning` frame is emitted on EVERY mock run on purpose: the real server
   only sends it for a non-English book whose reused designed voices were
   cleared, which mock mode has no way to reach, and this is the only frame
   whose whole point is that it must reach the user. Emitting it here keeps the
   frontend advisory path exercised in mock mode and in the e2e spec. */
async function mockStreamQaRepair({ bookId, chapterId, onTick }: QaRepairArgs): Promise<void> {
  onTick({ type: 'qa_scan', chapterId, flaggedCount: 2 });
  await wait(60);
  onTick({ type: 'splice_start', chapterId });
  onTick({
    type: 'warning',
    code: 'voice_language_mismatch',
    message:
      '1 designed voice(s) were cleared because they were designed for a different language ' +
      'than this book — re-design Eliza Carrick before generating.',
  });
  await wait(60);
  onTick({ type: 'chapter_assembling', chapterId, progress: 0.99 });
  await wait(60);
  /* Plan 286 (Task 11, parity with Task 27) — a QA repair's finalize always
     passes review: null, so the chapter's entry is dropped and the frame
     reports reviewOutcome: 'none', the same as the server. */
  mockRecordRender(bookId, chapterId, null);
  onTick({
    type: 'qa_repair_complete',
    chapterId,
    dryRun: false,
    repaired: [3, 7],
    stillSuspect: [],
    durationSec: 222,
    reviewOutcome: 'none',
  });
}

async function mockGetChapterAudio({ bookId, chapterId, duration }: AudioArgs): Promise<ChapterAudio> {
  await wait(120);
  /* Quality Gate marketing/wiki screenshots (#1286) — force totalSec=600 for
     Saltgrave chapter 7 regardless of what `duration` the caller passes.
     Saltgrave's chapters carry no `duration` field, so chapters-slice
     hydrates it to '00:00' — and the mini-player's Preview action (unlike
     ChapterSegmentStrip) explicitly forwards `chapter.duration`, which would
     otherwise collapse totalSec to 0 and make deriveIssues return no issues
     at all (its own guard: `!dur || dur <= 0 → return []`), silently
     breaking the preview-flagged scene's amber band. */
  const isFlaggedDemoChapter = DEMO_CAPTURE && bookId === 'hollow-tide-2' && chapterId === 7;
  const totalSec = isFlaggedDemoChapter ? 600 : parseDuration(duration || '10:00');
  const peakCount = 240;
  /* Deterministic per-chapter envelope: seed a tiny LCG from chapterId so each
     chapter has a stable-but-distinct waveform. (Was Math.random() — fine when
     peaks went unrendered, but the Listen-view rows now draw them, so the
     listen.png / listen-dark.png visual snapshots need a deterministic shape.) */
  let seed = ((Number(chapterId) || 1) * 1009) % 233280;
  const rand = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
  const peaks = Array.from({ length: peakCount }, (_, i) => {
    const base = 0.35 + 0.45 * Math.sin((i / peakCount) * Math.PI);
    return Math.max(0.05, Math.min(1, base + (rand() - 0.5) * 0.35));
  });
  /* Deterministic per-character segment layout so the Listen-view per-line
     re-record resolver (fs-26) has something to bite on in mock mode: split
     the chapter into four contiguous spans (narrator / halloran / narrator /
     narrator-late-suspect).  The two suspect segments are non-adjacent so
     deriveIssues produces TWO distinct IssueRegions rather than merging them
     — the e2e jump-to-issue test needs a "before" region (issue-1, halloran)
     and an "after" region (issue-2, late narrator) to prove the Next-issue
     button actually advances the playhead. */
  const third = totalSec / 3;
  /* issue-1: halloran at [third, third*2]; padded seekSec = third − 2.
     issue-2: late narrator at [third*2 + 88, totalSec]; padded seekSec =
     third*2 + 86.  Gap between padded end of issue-1 (third*2 + 2) and
     padded start of issue-2 (third*2 + 86) = 84 s → will NOT merge.
     For chapter 1 (duration '38:24' = 2304 s): third=768, lateStart=1624,
     seekSec-1=766 (33.2%), seekSec-2=1622 (70.4%). */
  const lateStart = third * 2 + 88;
  /* Quality Gate marketing/wiki screenshots (#1286) — Saltgrave chapter 7
     gets real cast ids and reason text for the two gate flavors that
     actually share this surface (acoustic + ASR content-QA), reusing this
     function's already-correct non-adjacent spacing rather than reinventing
     timings (spec's adversarial review round 2 flagged that risk explicitly). */
  return {
    /* #5962 / #5964 — the mini-player auto-seeks to the first issue's
       seekSec (198 s for a 600 s chapter); the 1 s stub-b.mp3 can't be seeked
       that far and the element errors ("Audio failed to load."). So the URL is
       silent audio generated at the chapter's mocked length (cached per
       duration, nothing long committed). The `#mock` fragment is load-bearing:
       after a repair/splice the mini player appends `?v=<audioRenderedAt>`, and
       Chromium refuses `blob:…?v=…` (MEDIA_ERR_SRC_NOT_SUPPORTED) — behind a
       fragment the suffix is inert and the blob still loads. */
    url:
      mockAudioExt(bookId) === 'm4a'
        ? `/mock-audio/${bookId}/${chapterId}/audio.m4a`
        : `${silentMp3Url(totalSec)}#mock`,
    durationSec: totalSec,
    peaks,
    sampleRate: 44100,
    segments: [
      /* fs-10 — production always emits a title beat first: 1.5 s of lead
         silence, the narrator-voiced title, then post-title silence before the
         first body segment. Mirroring that geometry (rather than tiling from 0)
         is what makes the frontend tests say something true about the real
         payload. */
      { start: 1.5, end: 3.5, characterId: 'narrator', kind: 'title' as const },
      { start: 5, end: third, characterId: 'narrator', sentenceId: 1 },
      {
        start: third,
        end: third * 2,
        characterId: isFlaggedDemoChapter ? 'dockhand-remy' : 'halloran',
        sentenceId: 2,
        suspect: true,
        reasons: isFlaggedDemoChapter
          ? ['Content drift — heard "the ropes" where the script says "the ledger."']
          : ['Long sentence — possible truncation'],
      },
      { start: third * 2, end: lateStart, characterId: 'narrator', sentenceId: 3 },
      {
        start: lateStart,
        end: totalSec,
        characterId: 'narrator',
        sentenceId: 4,
        suspect: true,
        reasons: isFlaggedDemoChapter
          ? ['Near-silent — dead air detected before this line.']
          : ['Pacing anomaly — possible mispronunciation'],
      },
    ],
  };
}

/* Previous (A) audio for the revision-diff a/b player. Resolves only when
   the mock store mirrors a `.previous` for this chapter (plan 286, D7) —
   the real backend 404s (→ null) under the same condition. */
async function mockGetChapterAudioPrevious({
  bookId,
  chapterId,
  duration,
}: AudioArgs): Promise<ChapterAudio | null> {
  await wait(120);
  if (!mockHasPrevious(bookId, chapterId)) return null;
  const totalSec = parseDuration(duration || '10:00');
  return {
    url:
      mockAudioExt(bookId) === 'm4a'
        ? `/mock-audio/${bookId}/${chapterId}/audio/previous.m4a`
        : stubAudioA,
    durationSec: totalSec,
    peaks: [],
    sampleRate: 44100,
    segments: [],
  };
}

async function mockGetVoiceSample({ modelKey }: VoiceSampleArgs): Promise<VoiceSample> {
  await wait(200);
  return { url: stubAudioA, durationSec: 12, cached: false, modelKey };
}

async function mockGetBaseVoiceSample({ modelKey }: BaseVoiceSampleArgs): Promise<VoiceSample> {
  await wait(200);
  return { url: stubAudioA, durationSec: 12, cached: false, modelKey };
}

async function mockPollRevisions(args: PollArgs): Promise<RevisionsResponse> {
  await wait(200);
  /* Filter drift to the requested book so the mock mirrors the server's
     per-book endpoint shape. The dev fixture seeds events for two
     books — the modal's multi-book grouping only renders if the slice
     accumulates entries from each book separately, which is what
     happens when `applyPoll` is called once per book. */
  const drift = DEMO_CAPTURE
    ? [
        ...VOICE_DRIFT_EVENTS.filter((d) => !args.bookId || d.bookId === args.bookId),
        ...HOLLOW_TIDE_DRIFT_EVENTS.filter((d) => !args.bookId || d.bookId === args.bookId),
      ]
    : VOICE_DRIFT_EVENTS.filter((d) => !args.bookId || d.bookId === args.bookId);
  /* Plan 286 — pending, dismissed etc. come from the per-book mock store (D7);
     drift the store has dismissed is filtered, as the server does. */
  const state = getMockRevisions(args.bookId);
  const dismissed = new Set(state.dismissed);
  return { ...state, drift: drift.filter((d) => !dismissed.has(d.id)) };
}

export {
  mockPollRevisions as _mockPollRevisions,
  mockGetChapterAudioPrevious as _mockGetChapterAudioPrevious,
  mockStreamSplice as _mockStreamSplice,
  mockStreamGeneration as _mockStreamGeneration,
  mockStreamQaRepair as _mockStreamQaRepair,
};

/* ── real fetch-based implementations ────────────────────────────────── */

async function realGetLibrary(): Promise<LibraryResponse> {
  const res = await fetch('/api/library');
  // #2278 review round 3, Finding 3 — /api/library sits behind the same
  // requireLanToken guard as listDevices, so its 401 body now carries
  // pairingOriginHint()'s port-correct guidance too; parse it via
  // apiErrorFromResponse (and its `fromServer` flag) instead of the raw
  // response text, so book-library.tsx can prefer it over recoveryHint()'s
  // own composed pointer when it's genuinely available.
  if (!res.ok) throw await apiErrorFromResponse(res, `Library scan failed (${res.status})`);
  return res.json();
}

async function realGetSeriesMemory(author: string, series: string): Promise<SeriesMemoryDetail> {
  const q = new URLSearchParams({ author, series });
  const res = await fetch(`/api/library/series-memory?${q}`);
  if (!res.ok) throw new Error(`series-memory failed (${res.status})`);
  return res.json();
}

async function realGetVoices(args?: {
  currentBookId?: string;
  engine?: string;
}): Promise<VoiceLibraryResponse> {
  const params = new URLSearchParams();
  if (args?.currentBookId) params.set('currentBookId', args.currentBookId);
  if (args?.engine) params.set('engine', args.engine);
  const qs = params.toString() ? `?${params.toString()}` : '';
  const res = await fetch(`/api/voices${qs}`);
  if (!res.ok)
    throw new Error(
      `Voice library fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realSetVoicePin(voiceId: string, pinned: boolean): Promise<void> {
  const res = await fetch(`/api/voices/${encodeURIComponent(voiceId)}/pin`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned }),
  });
  if (!res.ok)
    throw new Error(
      `Voice pin update failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
}

async function realGetBaseVoices(): Promise<{ voices: BaseVoice[] }> {
  const res = await fetch('/api/voices/base');
  if (!res.ok)
    throw new Error(
      `Base-voice catalog fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* Shape of the 409 Conflict body returned by PUT /api/voices/:voiceId/override
   when a cloned slot blocks propagation — matches openapi.yaml's 409 schema
   for this route exactly: `error` is the server's own human-readable sentence
   (never a fixed code string), and `skipped` is present only for the
   write-time residual-window refusal, absent for the two upfront refusals.
   Exported so the UI can render the refusal (e.g. a toast listing the
   affected books). */
export interface VoiceOverrideRefusedError {
  error: string;
  /* #5426: `scan_blind` marks the transient "a library folder could not be
     listed, retry" 409; absent on the consented-clone refusals. `confirm_needed` (#6391) is the
     question for a pick, which is answered, not thrown. */
  code?: 'scan_blind' | 'confirm_needed';
  skipped?: Array<{ bookDir: string; characterId: string; reason: string }>;
}

export class VoiceOverrideRefused extends Error {
  readonly status = 409;
  readonly body: VoiceOverrideRefusedError;
  constructor(body: VoiceOverrideRefusedError) {
    super(body.error);
    this.name = 'VoiceOverrideRefused';
    this.body = body;
  }
}

async function realSetVoiceOverride(
  voiceId: string,
  override: BaseVoice | null,
  opts?: VoiceOverrideScope,
): Promise<SetVoiceOverrideResponse> {
  const body: { override: BaseVoice | null } & VoiceOverrideScope = { override };
  if (opts?.scope) body.scope = opts.scope;
  if (opts?.bookId) body.bookId = opts.bookId;
  if (opts?.characterId) body.characterId = opts.characterId;
  if (opts?.voiceBefore !== undefined) body.voiceBefore = opts.voiceBefore;
  if (opts?.series) body.series = opts.series;
  if (opts?.seriesDigest) body.seriesDigest = opts.seriesDigest;
  if (opts?.confirmLastVoice) body.confirmLastVoice = true;
  const res = await fetch(`/api/voices/${encodeURIComponent(voiceId)}/override`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 409) {
    const refused = (await res.json()) as VoiceOverrideRefusedError &
      Partial<Omit<PickQuestion, 'message'>>;
    const asks = lastVoiceAnswer(refused as Parameters<typeof lastVoiceAnswer>[0]);
    if (asks) return asks;
    if (refused.code === 'confirm_needed') {
      const { error: message, seriesBooks = [], seriesDigest = '', listChanged } = refused;
      return { question: { message, seriesBooks, seriesDigest, listChanged } };
    }
    throw new VoiceOverrideRefused(refused);
  }
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    /* #6891 — the caller tells this one apart: nothing was written, for this book either. */
    if (res.status === 404 && text.includes('"voice_deleted"'))
      throw Object.assign(new Error((JSON.parse(text) as { error: string }).error), {
        code: 'voice_deleted',
      });
    throw new Error(`Voice override update failed (${res.status}): ${text}`);
  }
  return res.status === 204 ? {} : ((await res.json()) as SetVoiceOverrideResponse);
}

/* POST /api/books/:bookId/cast/tier
   Sets or clears ttsModelKey ('qwen3-tts-1.7b' | null) across every cast
   member sharing a voiceId in the same series. Series-scoped; the standalone
   exclusion is internal to the server walker. */
async function realSetCastTier(
  bookId: string,
  voiceId: string,
  ttsModelKey: 'qwen3-tts-1.7b' | null,
  /** 'book' (#6243): `voiceId` is a character id, and only that row of the book is written. */
  scope?: 'book',
): Promise<{ updated: number }> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/tier`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ voiceId, ttsModelKey, scope }),
  });
  if (!res.ok) throw new Error(`setCastTier failed: ${res.status}`);
  return (await res.json()) as { updated: number };
}

async function mockSetCastTier(
  _bookId: string,
  _voiceId: string,
  _ttsModelKey: 'qwen3-tts-1.7b' | null,
  _scope?: 'book',
): Promise<{ updated: number }> {
  // mock mode: PR4's local redux updateCharacter is the source of truth
  return { updated: 0 };
}

/* POST /api/books/:bookId/cast/:characterId/voice-override-linked (plan 122).
   Name/alias-aware series voice write used by the rebaseline approve: unifies
   voiceId across the recurring character's whole name/alias group and writes
   the override to every member book — so approving a collapsed modal row can't
   silently skip a book on a divergent key. Server rediscovers the group
   (respecting notLinkedTo); the caller only supplies the representative's home
   (bookId, characterId). */
export type LinkedOverrideResponse = ApiComponents['schemas']['LinkedVoiceOverrideResponse'];

async function realSetVoiceOverrideLinked(
  bookId: string,
  characterId: string,
  override: BaseVoice | null,
  opts?: { confirmLastVoice: true },
): Promise<LinkedOverrideResponse> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/voice-override-linked`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ override, ...opts }),
    },
  );
  if (!res.ok) {
    let body: { error?: string; code?: string; books?: number; unreadable?: boolean } = {};
    try {
      body = await res.json();
    } catch {
      /* not json */
    }
    const failure = new Error(body.error || `The voice could not be saved (${res.status}).`);
    if (body.code !== 'last_voice') throw failure;
    const { code, books, unreadable } = body;
    throw Object.assign(failure, { code, books, unreadable });
  }
  return res.json();
}

async function realDesignQwenVoice(
  bookId: string,
  characterId: string,
  args: DesignQwenVoiceArgs,
): Promise<DesignQwenVoiceResponse> {
  const { persona, sampleVoiceId, modelKey, preview, emotion, moveOffUnreadable } = args;
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/design-voice`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(persona !== undefined ? { persona } : {}),
        sampleVoiceId,
        modelKey,
        ...(preview ? { preview: true } : {}),
        ...(emotion ? { emotion } : {}),
        ...(moveOffUnreadable ? { moveOffUnreadable: true } : {}),
      }),
    },
  );
  if (!res.ok) {
    /* Read the body ONCE and reuse it for both the language-unset detector
       and the human message — qwen puts the marker in `code` and the message
       in `error`, so a single read must feed both. (#2246 Task 9c) */
    let body: string;
    try {
      body = await res.text();
    } catch {
      body = '';
    }
    let detail = '';
    if (body) {
      try {
        const parsed = JSON.parse(body) as { error?: unknown };
        detail = typeof parsed.error === 'string' ? parsed.error : '';
      } catch {
        /* not json */
      }
    }
    const err = new Error(detail || `Voice design failed (${res.status}).`);
    if (isLanguageUnsetBody(res.status, body)) {
      /* A 409 language_unset opens the language-guard modal instead of an error
         toast. Park the caller's promise: on save the retry re-runs the design
         call and hands its DesignQwenVoiceResponse to the awaiting caller; on
         dismiss the caller rejects with the original error. If the guard cannot
         resolve the book (emitLanguageGuard false), reject now — never hang. */
      return new Promise<DesignQwenVoiceResponse>((resolve, reject) => {
        const accepted = emitLanguageGuard({
          selector: { bookId },
          shape: '409',
          onRetry: () => realDesignQwenVoice(bookId, characterId, args).then(resolve, reject),
          onDismiss: () => reject(err),
        });
        if (!accepted) reject(err);
      });
    }
    throw err;
  }
  /* Response is JSON { voiceId, url, voiceUuid } pointing at the cached
     audition MP3 — which is also the 12s sample the player will hit.
     srv-43: voiceUuid lets the drawer stamp the in-memory voice so /sample
     resolves the uuid-keyed cache key without a full cast refetch. */
  const data = (await res.json()) as {
    voiceId?: string;
    url?: string;
    voiceUuid?: string;
    castVoices?: CastVoice[];
  };
  return {
    voiceId: data.voiceId ?? `qwen-${characterId}${preview ? '-preview' : ''}`,
    previewUrl: data.url ?? '',
    voiceUuid: data.voiceUuid,
    castVoices: data.castVoices,
  };
}

async function realPromoteQwenVoice(
  bookId: string,
  characterId: string,
  { previewVoiceId, sampleVoiceId, modelKey, replacesClone }: PromoteQwenVoiceArgs,
): Promise<PromoteQwenVoiceResponse> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/promote-voice`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewVoiceId, sampleVoiceId, modelKey, replacesClone }),
    },
  );
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Promoting the voice failed (${res.status}).`);
  }
  /* srv-43: voiceUuid is now in the promote response so the drawer can
     stamp the in-memory voice and /sample resolves the uuid-keyed cache. */
  const data = (await res.json()) as { voiceId?: string; url?: string; voiceUuid?: string; castVoices?: CastVoice[]; followers?: ApiComponents['schemas']['VoiceFollowers']; };
  return {
    voiceId: data.voiceId ?? '',
    url: data.url ?? '',
    voiceUuid: data.voiceUuid,
    castVoices: data.castVoices,
    followers: data.followers,
  };
}

async function realDiscardQwenPreview(
  bookId: string,
  characterId: string,
  { previewVoiceId, sampleVoiceId, modelKey }: PromoteQwenVoiceArgs,
): Promise<void> {
  /* Best-effort cleanup — swallow failures so a Cancel never blocks the UI. */
  await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/discard-voice`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewVoiceId, sampleVoiceId, modelKey }),
    },
  ).catch(() => {});
}

async function realImportManuscript({ text, file, fileName }: UploadArgs): Promise<ImportResponse> {
  if (file) {
    const form = new FormData();
    form.append('file', file, fileName ?? file.name);
    const res = await fetch('/api/import', { method: 'POST', body: form });
    if (!res.ok)
      throw new Error(`Import failed (${res.status}): ${(await res.text()) || res.statusText}`);
    return res.json();
  }
  if (text !== undefined) {
    const res = await fetch('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, fileName }),
    });
    if (!res.ok)
      throw new Error(`Import failed (${res.status}): ${(await res.text()) || res.statusText}`);
    return res.json();
  }
  throw new Error('importManuscript requires either `text` or `file`.');
}

async function realGetBookState(
  bookId: string,
  signal?: AbortSignal,
): Promise<BookStateResponse | null> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/state`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text();
    const inUse = bookInUseSentence(res.status, body);
    if (inUse) throw new BookInUseError(inUse);
    throw new Error(`Book state fetch failed (${res.status}): ${body || res.statusText}`);
  }
  return res.json();
}

/* Cold-boot rehydration for the top-bar AnalysisPill (plan 32, E2).
   Server resolves memory-first / disk-fallback / running→paused
   coercion (see server/src/routes/book-state.ts). Returns null on
   404 so the caller can treat "no in-flight analysis" the same as
   "endpoint not reachable" — both equivalent to "no pill". */
async function realGetAnalysisState(
  bookId: string,
  signal?: AbortSignal,
): Promise<AnalysisStateResponse | null> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/analysis/state`, { signal });
  if (res.status === 404) return null;
  if (!res.ok)
    throw new Error(
      `Analysis state fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* Mock counterpart — returns null (no in-flight analysis) since mock
   mode has no disk-backed workspace nor a live analyzer. Layout's
   discovery effect treats null the same as 404 (no pill). */
async function mockGetAnalysisState(
  _bookId: string,
  _signal?: AbortSignal,
): Promise<AnalysisStateResponse | null> {
  await wait(20);
  return null;
}

/* #3774 — which long jobs hold the book right now (`GET /:bookId/busy`). The
   Generate view disables "Include in book" while any is registered. Mock mode
   has no job registry, so it is never busy. */
type BookBusyKinds =
  ApiPaths['/api/books/{bookId}/busy']['get']['responses']['200']['content']['application/json']['kinds'];

async function realGetBookBusy(bookId: string): Promise<BookBusyKinds> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/busy`);
  if (!res.ok)
    throw new Error(`Book busy fetch failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return ((await res.json()) as { kinds: BookBusyKinds }).kinds;
}

export async function mockGetBookBusy(bookId: string): Promise<BookBusyKinds> {
  return [...MOCK_RUNNING_ANALYSIS].some((r) => r.bookId === bookId) ? ['analysis'] : [];
}

/* fs-51 — per-book performance-QA report (acoustic re-record rate, ASR
   drift, voice-drift mismatches, config-drift events). */
async function realGetQaReport(bookId: string): Promise<BookQaReport> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/qa-report`);
  if (!res.ok)
    throw new Error(
      `QA report fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* Quality Gate marketing/wiki screenshots — a realistic mixed report for
   Saltgrave (hollow-tide-2), reusing the SAME two drift events the
   voice-drift-report scene already shows for this book, so the QA receipt
   and the drift modal agree with each other rather than telling two
   different stories about the same book. */
const HOLLOW_TIDE_QA_REPORT: BookQaReport = {
  bookId: 'hollow-tide-2',
  generatedAt: '2026-06-12T09:00:00.000Z',
  chaptersRendered: 7,
  chaptersTotal: 11,
  totalLines: 640,
  acoustic: { linesChecked: 640, linesRerecorded: 5, chaptersFlagged: 1 },
  asr: { linesVerified: 640, linesFlaggedDrift: 2 },
  voiceDrift: {
    attribution: 'full',
    speakerCheckEnabled: true,
    chaptersEligible: 7,
    chaptersScored: 7,
    chaptersEmbedFailed: 0,
    chaptersWithVerdicts: 7,
    charactersOnRoster: 6,
    charactersChecked: 6,
    charactersPending: [],
    charactersNeedingRerender: [],
    mismatches: [{ characterId: 'insp-cray', chapterId: 2, fixable: true }],
    inconclusiveCount: 0,
    uncheckedCharacterIds: [],
  },
  configDrift: {
    // Derived from HOLLOW_TIDE_DRIFT_EVENTS rather than hand-typed, so the
    // counts can never silently drift from the events list they summarize —
    // the same "two hand-authored fixtures with no sync guard" hazard Task 2's
    // seriesMemory/MOCK_SERIES_MEMORY consistency test exists to prevent.
    counts: {
      mild: HOLLOW_TIDE_DRIFT_EVENTS.filter((e) => e.severity === 'mild').length,
      moderate: HOLLOW_TIDE_DRIFT_EVENTS.filter((e) => e.severity === 'moderate').length,
      severe: HOLLOW_TIDE_DRIFT_EVENTS.filter((e) => e.severity === 'severe').length,
    },
    events: HOLLOW_TIDE_DRIFT_EVENTS,
  },
};

async function mockGetQaReport(bookId: string): Promise<BookQaReport> {
  /* srv-36 hardening (Task 14 e2e) — the mock otherwise ignores bookId and
     always returns the same fixed MOCK_QA_REPORT (voiceDrift.charactersPending
     is always []), so there's no way to reach the Resume-scoring branch of
     VoiceMatchRow (src/components/qa-report-card.tsx) through the mock's
     default response. Browser-level specs can seed
     `window.__mockQaReportOverride` to force an arbitrary report shape —
     mirrors the existing `window.__mockGenConcurrency` idiom
     (mockStreamGeneration, above) rather than inventing a new mechanism.
     Checked first (test-authored, most specific intent) — falls through to
     the marketing capture's own hollow-tide-2 override below when unset. */
  const override =
    typeof window !== 'undefined'
      ? (window as unknown as { __mockQaReportOverride?: BookQaReport }).__mockQaReportOverride
      : undefined;
  if (override) return override;
  if (DEMO_CAPTURE && bookId === 'hollow-tide-2') return HOLLOW_TIDE_QA_REPORT;
  return MOCK_QA_REPORT;
}

async function realResumeScoring(bookId: string): Promise<void> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/resume-scoring`, { method: 'POST' });
  if (!res.ok && res.status !== 409)
    throw new Error(
      `Resume scoring failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  if (res.status === 409) {
    /* Three distinct refusals share the 409: a live generation run, (#4235) a splice /
       QA repair on the book, or (#4454) Render-integrity QA being switched off. The
       server's fixed, path-free sentence says which. */
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    const message = typeof body?.error === 'string' && body.error ? body.error : 'Scoring cannot resume right now.';
    throw Object.assign(new Error(message), { code: 'resume-scoring-refused' });
  }
}

async function mockResumeScoring(_bookId: string): Promise<void> {
  // No-op in mock mode — there's no real scoreBook to trigger.
}

/* Workspace-wide cold-boot scan. Library layout calls this once on
   mount; if any snapshots come back AND no live analysis stream is
   already in the slice, the pill seeds from the most-recent one (the
   server sorts DESC by writtenAt so index 0 wins). Failure-tolerant
   on the client: a network error returns an empty list rather than
   throwing so a missing endpoint can't break the library view's
   render. */
async function realGetActiveAnalyses(): Promise<ActiveAnalysesResponse> {
  try {
    const res = await fetch('/api/library/active-analyses');
    if (!res.ok) return { snapshots: [] };
    return res.json();
  } catch {
    return { snapshots: [] };
  }
}

/* Mock counterpart — empty list, same shape. Mock mode has no disk-
   backed workspace, so there's nothing to surface. */
async function mockGetActiveAnalyses(): Promise<ActiveAnalysesResponse> {
  await wait(20);
  return { snapshots: [] };
}

/* Per-book dropped-quote ledger. Append-only file written by the two
   analysis routes after the verify pass — see
   server/src/store/dropped-quotes.ts for the envelope shape and
   server/src/routes/book-state.ts for the handler. Returns an empty
   envelope when the file doesn't exist yet (no analysis run has
   produced drops). */
async function realGetDroppedQuotes(bookId: string): Promise<DroppedQuotesResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/dropped-quotes`);
  if (!res.ok)
    throw new Error(
      `Dropped-quotes fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function mockGetDroppedQuotes(_bookId: string): Promise<DroppedQuotesResponse> {
  await wait(40);
  return { manuscriptId: 'mock', batches: [] };
}

async function realPutBookState(bookId: string, req: PutStateRequest): Promise<PutStateResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/state`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    /* #2165 — every deliberate refusal this route sends (an analysis is
       running, an Author/Series/Title collision, a cloned-voice consent
       refusal) is a 409 carrying `{ error: '…' }`, and that sentence reaches
       the user verbatim through BooksRoute's showError. Surface the sentence,
       not the envelope. Non-JSON bodies (a proxy's 502 page, an empty 500)
       fall through to the raw text exactly as before. */
    const body = await res.text();
    let detail = body || res.statusText;
    let code: string | undefined;
    let fields: string[] | undefined;
    try {
      const parsed = JSON.parse(body) as { error?: unknown; code?: unknown; fields?: unknown };
      if (typeof parsed.error === 'string' && parsed.error) detail = parsed.error;
      if (typeof parsed.code === 'string') code = parsed.code;
      if (Array.isArray(parsed.fields) && parsed.fields.every((f) => typeof f === 'string')) {
        fields = parsed.fields as string[];
      }
    } catch {
      /* not JSON — keep the raw body */
    }
    /* Plan 289 — `code` (409 `stale_revision`) lets the persistence layer tell
       a refused-because-stale save from a transport failure; `fields` names the
       stale ones (absent or malformed reads as undefined). */
    throw Object.assign(new Error(`Book state PUT failed (${res.status}): ${detail}`), { code, fields });
  }
  return (await res.json()) as PutStateResponse;
}

/* Plan 47 — per-book resume bookmark.
   GET returns null when no session has been recorded yet (file
   absent). PUT body is `{ chapterId, currentSec }`; server stamps
   updatedAt and returns the saved record. The mini-player calls PUT
   debounced (~once per 5 s) during playback, plus a final flush on
   chapter switch / close. The Listen view reads GET on book hydrate
   for the "Resume at MM:SS" pill.
   Extended in plan 53 with optional `playbackRate` + `markers`. */
export interface ListenProgressMarker {
  id: string;
  chapterId: number;
  sec: number;
  label: string;
  kind: 'note' | 'rerecord';
  createdAt: string;
}

export interface ListenProgress {
  chapterId: number;
  currentSec: number;
  updatedAt: string;
  /* Plan 53. */
  playbackRate?: number;
  markers?: ListenProgressMarker[];
  /* fs-15 shelf controls — Continue-listening flags set via setShelfStatus. */
  finished?: boolean;
  finishedAt?: string;
  hidden?: boolean;
  dismissedAt?: string;
}

/** fs-15 shelf controls — POST /shelf-status body. At least one boolean. */
export interface ShelfStatusArgs {
  finished?: boolean;
  hidden?: boolean;
}

/* Plan 53 — PUT body extension. chapterId/currentSec stay required so
   the mini-player's debounced position save needs no extra arguments;
   playbackRate + markers are opt-in patches the picker / marker UI
   pass. */
export interface PutListenProgressArgs {
  chapterId: number;
  currentSec: number;
  playbackRate?: number;
  markers?: ListenProgressMarker[];
}

async function realGetListenProgress(bookId: string): Promise<ListenProgress | null> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/listen-progress`);
  if (!res.ok)
    throw new Error(
      `Listen-progress GET failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realPutListenProgress(
  bookId: string,
  args: PutListenProgressArgs,
): Promise<ListenProgress> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/listen-progress`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  if (!res.ok)
    throw new Error(
      `Listen-progress PUT failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* fs-15/fs-16 — listen-stats + library aggregates. */
async function realPutListenStats(bookId: string, body: ListenStatsPutBody) {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/listen-stats`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok)
    throw new Error(
      `listen-stats PUT failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realGetLibraryStats() {
  const res = await fetch('/api/library/stats');
  if (!res.ok)
    throw new Error(
      `library stats GET failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realGetContinueListening() {
  const res = await fetch('/api/library/continue-listening');
  if (!res.ok)
    throw new Error(
      `continue-listening GET failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* fs-15 shelf controls — mark a book finished / hide it from the rail. */
async function realSetShelfStatus(bookId: string, body: ShelfStatusArgs): Promise<ListenProgress> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/shelf-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok)
    throw new Error(
      `shelf-status POST failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* Multi-source cover endpoints (OpenLibrary / Apple Books / Google Books).
   The picker modal calls findCoverCandidates on open, then setCover when
   the user clicks a thumbnail; removeCover reverts to the procedural
   gradient. See server/src/routes/cover.ts for the upstream behaviour. */
async function realFindCoverCandidates(bookId: string): Promise<{ candidates: CoverCandidate[] }> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cover/candidates`);
  if (!res.ok)
    throw new Error(
      `Cover candidates fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realSetCover(
  bookId: string,
  candidateId: string,
): Promise<{ coverImageUrl: string }> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ candidateId }),
  });
  if (!res.ok)
    throw new Error(`Cover save failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

/** `coverImageUrl` is the designed cover that took the removed one's place, or
    null when none can be drawn. */
async function realRemoveCover(bookId: string): Promise<{ coverImageUrl: string | null }> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cover`, { method: 'DELETE' });
  if (!res.ok)
    throw new Error(`Cover remove failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

/** A failed designed-cover save; `code` and `script` carry the server's 422 body,
    `serverError` its `error` sentence. */
export class DesignedCoverError extends Error {
  constructor(
    message: string,
    public code?: string,
    public script?: 'cjk-sc' | 'cjk-jp',
    public serverError?: string,
  ) {
    super(message);
    this.name = 'DesignedCoverError';
  }
}

async function realSetDesignedCover(bookId: string): Promise<{ coverImageUrl: string }> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cover/designed`, {
    method: 'POST',
  });
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    let body: { code?: string; script?: 'cjk-sc' | 'cjk-jp'; error?: unknown } = {};
    try {
      body = JSON.parse(text) ?? {};
    } catch {
      /* Not JSON; the message below still carries the text. */
    }
    throw new DesignedCoverError(
      `Designed cover save failed (${res.status}): ${text}`,
      body.code,
      body.script,
      typeof body.error === 'string' && body.error ? body.error : undefined,
    );
  }
  return res.json();
}

export type CoverMeta =
  ApiPaths['/api/books/{bookId}/cover/meta']['get']['responses'][200]['content']['application/json'];

async function realGetCoverMeta(bookId: string): Promise<CoverMeta> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cover/meta`);
  if (!res.ok)
    throw new Error(
      `Cover lookup failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* Plan 40 — local-disk cover upload + render-time framing. Server route
   in server/src/routes/cover.ts. */

export type UploadCoverErrorKind = 'invalid_mime' | 'oversize' | 'transcode_failed' | 'unknown';

export class UploadCoverError extends Error {
  constructor(
    public kind: UploadCoverErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'UploadCoverError';
  }
}

async function realUploadCover(
  bookId: string,
  file: File,
): Promise<{ coverImageUrl: string; originalFilename: string | null }> {
  const form = new FormData();
  form.append('image', file, file.name);
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cover/upload`, {
    method: 'POST',
    body: form,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; kind?: string };
    const kind: UploadCoverErrorKind =
      res.status === 415
        ? 'invalid_mime'
        : res.status === 413
          ? 'oversize'
          : res.status === 502
            ? 'transcode_failed'
            : 'unknown';
    throw new UploadCoverError(kind, body.error ?? `Cover upload failed (${res.status})`);
  }
  return res.json();
}

async function realPatchCoverFraming(
  bookId: string,
  framing: { offsetX: number; offsetY: number; zoom: number },
): Promise<void> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cover/framing`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(framing),
  });
  if (!res.ok)
    throw new Error(
      `Cover framing save failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
}

/* #4013 — the cover choices of a staged import (server/src/routes/import-cover.ts). */

/** The details the designed cover is drawn from, as the confirm screen holds them. */
export interface StagedDesignedFields {
  title: string;
  author: string;
  series: string;
  seriesPosition: number | null;
  isStandalone: boolean;
  language: string | null;
}

const stagedCoverBase = (tempId: string) => `/api/import/${encodeURIComponent(tempId)}/cover`;

async function realFindStagedCoverCandidates(
  tempId: string,
  query: { title: string; author: string },
): Promise<{ candidates: CoverCandidate[] }> {
  const res = await fetch(`${stagedCoverBase(tempId)}/candidates?${new URLSearchParams(query)}`);
  if (!res.ok)
    throw new Error(
      `Cover candidates fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

function realStagedCoverPreviewUrl(tempId: string, key: string): string {
  return `${stagedCoverBase(tempId)}/preview/${encodeURIComponent(key)}`;
}

function realStagedDesignedPreviewUrl(tempId: string, fields: StagedDesignedFields): string {
  const query = new URLSearchParams({ title: fields.title, author: fields.author });
  if (fields.isStandalone) query.set('isStandalone', '1');
  else {
    query.set('series', fields.series);
    if (fields.seriesPosition !== null)
      query.set('seriesPosition', String(fields.seriesPosition));
  }
  if (fields.language) query.set('language', fields.language);
  return `${stagedCoverBase(tempId)}/designed-preview?${query}`;
}

export type StagedPreviewProbe =
  | { ok: true }
  | { ok: false; status: number; code?: string; script?: 'cjk-sc' | 'cjk-jp' };

/** Ask for a staged preview and say why it was refused, which `<img>` cannot.
    Status 0 means the request itself failed. */
async function realProbeStagedPreview(url: string): Promise<StagedPreviewProbe> {
  try {
    const res = await fetch(url);
    if (res.ok) return { ok: true };
    const body = (await res.json().catch(() => ({}))) as {
      code?: string;
      script?: 'cjk-sc' | 'cjk-jp';
    };
    return { ok: false, status: res.status, code: body.code, script: body.script };
  } catch {
    return { ok: false, status: 0 };
  }
}

async function realUploadStagedCover(
  tempId: string,
  file: File,
): Promise<{ choiceKey: 'upload' }> {
  const form = new FormData();
  form.append('image', file, file.name);
  const res = await fetch(`${stagedCoverBase(tempId)}/upload`, { method: 'POST', body: form });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    const kind: UploadCoverErrorKind =
      res.status === 415
        ? 'invalid_mime'
        : res.status === 413
          ? 'oversize'
          : res.status === 502
            ? 'transcode_failed'
            : 'unknown';
    throw new UploadCoverError(kind, body.error ?? `Cover upload failed (${res.status})`);
  }
  return res.json();
}

async function mockFindStagedCoverCandidates(
  _tempId: string,
  _query: { title: string; author: string },
): Promise<{ candidates: CoverCandidate[] }> {
  await wait(180);
  return {
    candidates: MOCK_STAGED_COVER_CANDIDATES.map((c) => ({ ...c, coverUrl: mockStagedCover })),
  };
}

function mockStagedCoverPreviewUrl(_tempId: string, _key: string): string {
  return mockStagedCover;
}

function mockStagedDesignedPreviewUrl(_tempId: string, _fields: StagedDesignedFields): string {
  return mockStagedCover;
}

async function mockProbeStagedPreview(_url: string): Promise<StagedPreviewProbe> {
  return { ok: true };
}

async function mockUploadStagedCover(
  _tempId: string,
  _file: File,
): Promise<{ choiceKey: 'upload' }> {
  await wait(120);
  return { choiceKey: 'upload' };
}

/* Mock counterparts. The fake candidates span the three real sources
   (OpenLibrary + Apple Books + Google Books) so the picker's source
   badges render under VITE_USE_MOCKS=true; they point at real
   OpenLibrary image URLs so thumbnails resolve. setCover returns the
   picked URL directly so the library card swaps the cover without a
   real server round-trip. */
const MOCK_COVER_CANDIDATES: CoverCandidate[] = [
  {
    id: 'openlibrary:8739161',
    source: 'openlibrary',
    coverUrl: 'https://covers.openlibrary.org/b/id/8739161-L.jpg',
    edition: 'Aladdin · 2012',
  },
  {
    id: 'apple:1444008227',
    source: 'apple',
    coverUrl: 'https://covers.openlibrary.org/b/id/13035811-L.jpg',
    edition: '2013',
  },
  {
    id: 'google:zNFuDwAAQBAJ',
    source: 'google',
    coverUrl: 'https://covers.openlibrary.org/b/id/14625765-L.jpg',
    edition: 'HarperCollins · 2014',
  },
  {
    id: 'openlibrary:11193889',
    source: 'openlibrary',
    coverUrl: 'https://covers.openlibrary.org/b/id/11193889-L.jpg',
    edition: 'Aladdin · 2015',
  },
];

async function mockFindCoverCandidates(_bookId: string): Promise<{ candidates: CoverCandidate[] }> {
  await wait(180);
  return { candidates: MOCK_COVER_CANDIDATES };
}

async function mockSetCover(
  _bookId: string,
  candidateId: string,
): Promise<{ coverImageUrl: string }> {
  await wait(80);
  const hit = MOCK_COVER_CANDIDATES.find((c) => c.id === candidateId);
  return { coverImageUrl: hit?.coverUrl ?? MOCK_COVER_CANDIDATES[0].coverUrl };
}

async function mockRemoveCover(_bookId: string): Promise<{ coverImageUrl: string | null }> {
  await wait(40);
  return { coverImageUrl: mockStagedCover };
}

async function mockSetDesignedCover(_bookId: string): Promise<{ coverImageUrl: string }> {
  await wait(80);
  return { coverImageUrl: mockStagedCover };
}

async function mockGetCoverMeta(_bookId: string): Promise<CoverMeta> {
  await wait(40);
  return { coverImageUrl: mockStagedCover, source: 'designed', searching: false };
}

export async function mockUploadCover(
  bookId: string,
  file: File,
): Promise<{ coverImageUrl: string; originalFilename: string | null }> {
  await wait(120);
  // #5968 — return the server-shaped cover path (safeImageSrc rejects blob: URLs).
  // The Vite dev server's mock-cover middleware (src/mocks/vite-mock-cover-plugin.ts)
  // keeps the bytes and serves them at that path; if the PUT does not land the
  // path doesn't resolve, so a plain <img> of it errors and shows its own
  // fallback (the picker's Frame preview has none — it just shows no image).
  const id = encodeURIComponent(bookId);
  try {
    const res = await fetch(`/__mock/cover/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    if (!res.ok) {
      console.warn(
        `mock cover upload: PUT /__mock/cover/${id} answered ${res.status} — the cover won't resolve (stale dev server?)`,
      );
    }
  } catch {
    /* no dev server behind us (unit tests) — the path simply won't resolve */
  }
  return { coverImageUrl: `/api/books/${id}/cover`, originalFilename: file.name };
}

async function mockPatchCoverFraming(
  _bookId: string,
  _framing: { offsetX: number; offsetY: number; zoom: number },
): Promise<void> {
  await wait(40);
}

async function realConfirmBook(body: ConfirmBookRequest): Promise<ConfirmBookResponse> {
  const res = await fetch('/api/books', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 409) {
    const err = await res.json().catch(() => ({}));
    if ((err as { error?: string }).error === 'cover_preview_expired') {
      throw new CoverPreviewExpiredError();
    }
    throw new SlugCollisionError(
      (err as { suggestedTitle?: string }).suggestedTitle ?? `${body.title} (2)`,
    );
  }
  if (!res.ok)
    throw new Error(`Confirm failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

/** The previewed cover chosen at Confirm is no longer cached on the server. */
export class CoverPreviewExpiredError extends Error {
  constructor() {
    super('The cover preview expired.');
    this.name = 'CoverPreviewExpiredError';
  }
}

export class SlugCollisionError extends Error {
  suggestedTitle: string;
  constructor(suggestedTitle: string) {
    super(`A book with this title already exists. Try: ${suggestedTitle}`);
    this.name = 'SlugCollisionError';
    this.suggestedTitle = suggestedTitle;
  }
}

async function realUploadManuscript({
  text,
  file,
  fileName,
  format,
}: UploadArgs): Promise<UploadResponse> {
  if (file) {
    const form = new FormData();
    form.append('file', file, fileName ?? file.name);
    if (format) form.append('format', format);
    const res = await fetch('/api/manuscripts', { method: 'POST', body: form });
    if (!res.ok)
      throw new Error(`Upload failed (${res.status}): ${(await res.text()) || res.statusText}`);
    return res.json();
  }
  if (text !== undefined) {
    const res = await fetch('/api/manuscripts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, title: undefined, fileName }),
    });
    if (!res.ok)
      throw new Error(`Upload failed (${res.status}): ${(await res.text()) || res.statusText}`);
    return res.json();
  }
  throw new Error('uploadManuscript requires either `text` or `file`.');
}

/* #3084 F7 — one structured "how to fix this failure" entry, mirroring the
   server's `AnalysisFailureFix` (server/src/routes/failure-taxonomy.ts) via
   the generated OpenAPI schema. `settingKey` names an Advanced Settings knob
   (the frontend deep-links it as `#/advanced?focus=<key>`); `wikiPage` is a
   docs wiki page NAME (never an anchor) that the renderer narrows with
   `isWikiPage` before building a URL; a fix with neither (e.g. "switch
   model") is label-only. `endpointField` (an endpoint's own field) and
   `reasoningSetting` (a Gemini or Ollama model's reasoning level) are both
   emitted by the server's `reasoningOverflowFixes`. */
export type AnalysisFailureFix = ApiComponents['schemas']['AnalysisFailureFix'];

interface AnalysisStreamEvent {
  kind:
    | 'phase'
    | 'result'
    | 'error'
    | 'log'
    | 'heartbeat'
    | 'cast-update'
    | 'eta'
    | 'chapter-failed'
    | 'chapter-resolved'
    | 'throttle'
    | 'series-prior'
    | 'warning';
  phaseId?: number;
  progress?: number;
  label?: string;
  /** `phase` — the run's combined engine and endpoint card after a fallback switch (J). */
  analysisEngine?: string;
  analysisGpu?: string;
  /** `phase` — #5156: set only on the catch-up replay; each phase's last reported model, by phase id. */
  phaseModels?: Record<string, unknown>;
  response?: AnalyseResponse;
  message?: string;
  code?: string;
  remediation?: string;
  /** `chapter-failed` — which phase failed (plan 287). */
  phase?: 'cast' | 'attribution';
  /** #3084 F7 — terminal `error` frames on the analysis streams carry a
      structured "how to fix" list when the classifier can name something
      actionable (e.g. the settings that bound a reasoning overflow). Absent
      on every route-own terminal code and on pre-2b servers. */
  fixes?: AnalysisFailureFix[];
  chapterId?: number;
  /** Structured upstream detail (Google's `status` + `details[]` for ApiError
      envelopes; falls back to the raw SDK message). Rendered in a collapsible
      block in the analysing view so the headline stays readable. */
  detail?: string;
  /** Carried on `stage1_shrink_refused` error events so the view can render
      a precise "Would drop from N to M characters" prompt without
      regex'ing the message string. */
  prevCharCount?: number;
  nextCharCount?: number;
  /** Carried on the `series-prior` event emitted once at Phase 0 entry.
      `count` is the total number of carry-over characters; `names` is
      the first three for the "Carrying in Wren, Marlow, Oduvan +N" pill
      copy. Series carry-over is detection-time only -- the confirm-time
      voice-match (plan 09) is a separate surface. */
  count?: number;
  names?: string[];
  live?: AnalysisLiveInfo;
  /* Heartbeat fields. */
  receivedBytes?: number;
  charsPerSec?: number;
  elapsedMs?: number;
  sinceLastChunkMs?: number;
  chapterIndex?: number;
  /* cast-update field — full running-roster snapshot from Phase 0a. */
  characters?: import('./types').Character[];
  /* eta field — server's refined total remaining wall-clock ms. */
  remainingMs?: number;
  /* throttle fields. `waitMs` is how long the analyzer is sleeping
     before its next attempt; `reason` is which of RPM/TPM/RPD/Google's
     retry-delay forced the wait. `model` lets the UI name the model in
     the pill copy ("Throttling Gemini 3.1 Flash Lite · resuming in 4s"). */
  model?: string;
  waitMs?: number;
  reason?: 'rpm' | 'tpm' | 'rpd' | 'retry-after';
}

export class AnalysisError extends Error {
  code: string;
  detail?: string;
  /** Populated for `stage1_shrink_refused` errors so the analysing view
      can render a precise "Would drop from N to M characters" banner +
      "Accept smaller roster" button without parsing the message. */
  prevCharCount?: number;
  nextCharCount?: number;
  /** Human-readable remediation hint from the server's FailureCode
      classification — mirrors the `remediation` field on `kind:'error'`
      SSE events and surfaces in the run-error panel. */
  remediation?: string;
  /** #3084 F7 — structured "how to fix" list carried on the terminal
      `error` frame (mirrors `fixes` on the SSE payload). Undefined for
      every failure the classifier has nothing actionable for, and for
      route-own terminal codes. The run-level error panel and the
      persistent reasoning-overflow toast render it; the middleware
      copies it into `setHalted` and `pushToast`. */
  fixes?: AnalysisFailureFix[];
  /** #3967 — on a `main_analysis_running` refusal: the writer it was refused against is
      only still stopping, not live. Absent on every other error. */
  draining?: boolean;
  /** #5145 — on a `chapter_analysis_mismatch` refusal: the chapter whose saved analysis does not
      match its text (the one to re-analyse). Absent on every other error. */
  chapterId?: number;
  constructor(
    message: string,
    code: string,
    detail?: string,
    prevCharCount?: number,
    nextCharCount?: number,
    remediation?: string,
    /* Optional 7th param (#3084 F7) — every pre-2b call site keeps
       compiling unchanged. */
    fixes?: AnalysisFailureFix[],
  ) {
    super(message);
    this.name = 'AnalysisError';
    this.code = code;
    this.detail = detail;
    this.prevCharCount = prevCharCount;
    this.nextCharCount = nextCharCount;
    this.remediation = remediation;
    this.fixes = fixes;
  }
}


/* #3967 — carry an SSE error frame's `draining` onto the error, when it has one. */
function withDraining(err: AnalysisError, draining: unknown): AnalysisError {
  if (typeof draining === 'boolean') err.draining = draining;
  return err;
}

/* #3435 decision A — a 409 refusal body (`{ error, message, draining? }`) as the
   same AnalysisError(message, code) the late-check SSE `error` frame becomes
   through each reader's `kind: 'error'` branch, so callers handle one shape.
   Null for any other body. */
function analysisRefusalFromBody(status: number, body: string, codes: readonly string[]): AnalysisError | null {
  if (status !== 409) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const { error, message, code, chapterId } = (parsed ?? {}) as {
    error?: unknown;
    message?: unknown;
    code?: unknown;
    chapterId?: unknown;
  };
  /* #3829 - the restructure routes' shape: the curated sentence is in `error`, the code in `code`. */
  /* #3436 - `book_busy` (the book is rendering) carries the same shape. */
  /* #5145 - `chapter_analysis_mismatch` (a chapter's saved sentences are in no chapter) carries the same shape. */
  /* #5001 - so does `design_in_progress` (a "Design full cast" run is live for the book). */
  if (
    (code === 'hints_out_of_sync' ||
      code === 'chapter_analysis_mismatch' ||
      code === 'book_busy' ||
      code === 'design_in_progress') &&
    typeof error === 'string' &&
    error
  ) {
    const refusal = new AnalysisError(error, code);
    if (code === 'chapter_analysis_mismatch' && typeof chapterId === 'number') refusal.chapterId = chapterId;
    return refusal;
  }
  if (typeof error !== 'string' || !codes.includes(error)) return null;
  const refusal = new AnalysisError(typeof message === 'string' && message ? message : 'Analysis refused.', error);
  if (typeof (parsed as { draining?: unknown }).draining === 'boolean') refusal.draining = (parsed as { draining: boolean }).draining;
  return refusal;
}

/* #3084 wave 3d review pass 4 (J) — the run engine/card a phase event carries after a fallback switch.
   An engine this client does not know is dropped rather than trusted. Always both keys, so a plain event
   reads as "no change". */
function runEngineOf(payload: AnalysisStreamEvent): { analysisEngine: AnalysisEngine | undefined; analysisGpu: string | undefined } {
  const e = payload.analysisEngine;
  const known = e === 'local' || e === 'openai' || e === 'gemini' ? e : undefined;
  return { analysisEngine: known, analysisGpu: known && typeof payload.analysisGpu === 'string' ? payload.analysisGpu : undefined };
}

/* #5156 — the per-phase model map a catch-up replay carries; entries that are not a string model
   keyed by a phase number are dropped. */
function phaseModelsOf(payload: AnalysisStreamEvent): Record<number, string> | undefined {
  if (!payload.phaseModels || typeof payload.phaseModels !== 'object') return undefined;
  const out: Record<number, string> = {};
  for (const [k, v] of Object.entries(payload.phaseModels)) {
    if (typeof v === 'string' && v && Number.isInteger(Number(k))) out[Number(k)] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function realAnalyseManuscript(
  manuscriptId: string,
  opts: AnalyseOpts = {},
): Promise<AnalyseResponse> {
  const {
    signal,
    onPhase,
    onLog,
    onHeartbeat,
    onEta,
    onCastUpdate,
    onChapterFailed,
    onChapterResolved,
    onThrottle,
    onSeriesPrior,
    onWarning,
    model,
    phase0Model,
    phase1Model,
    fresh,
    allowStage1Shrink,
    analyseWithoutSavedVoices,
  } = opts;
  const hasBody =
    model !== undefined ||
    phase0Model !== undefined ||
    phase1Model !== undefined ||
    fresh !== undefined ||
    allowStage1Shrink !== undefined ||
    analyseWithoutSavedVoices !== undefined;
  const res = await fetch(`/api/manuscripts/${encodeURIComponent(manuscriptId)}/analysis`, {
    method: 'POST',
    headers: hasBody ? { 'Content-Type': 'application/json' } : undefined,
    body: hasBody
      ? JSON.stringify({ model, phase0Model, phase1Model, fresh, allowStage1Shrink, analyseWithoutSavedVoices })
      : undefined,
    signal,
  });
  if (!res.ok) {
    /* Task 9 (#2246) — analysis is manuscript-scoped, so a language-unset 409
       is routed to the guard with a `{ manuscriptId }` selector (the guard
       resolves the book via its manuscriptId) instead of the generic throw.
       This function never used to read the body on failure, so there was
       nothing to detect on until now. On save the retry re-runs this same
       call and hands its AnalyseResponse to the awaiting caller; on dismiss the
       caller rejects with the original error. If the guard cannot resolve the
       manuscript (emitLanguageGuard false), reject now — never hang. */
    const body = await res.text().catch(() => '');
    const msg = `Analysis stream failed (${res.status}).`;
    if (isLanguageUnsetBody(res.status, body)) {
      return new Promise<AnalyseResponse>((resolve, reject) => {
        const accepted = emitLanguageGuard({
          selector: { manuscriptId },
          shape: '409',
          onRetry: () => realAnalyseManuscript(manuscriptId, opts).then(resolve, reject),
          onDismiss: () => reject(new AnalysisError(msg, ANALYSIS_STREAM_FAILED)),
        });
        if (!accepted) reject(new AnalysisError(msg, ANALYSIS_STREAM_FAILED));
      });
    }
    /* #3435 — a start refused because a chapter retry is running, or because
       the previous run is still stopping. */
    const refusal = analysisRefusalFromBody(res.status, body, [
      'subset_analysis_running',
      'main_analysis_running',
      'chapters_restructuring',
    ]);
    if (refusal) throw refusal;
    throw new AnalysisError(bookInUseSentence(res.status, body) ?? msg, ANALYSIS_STREAM_FAILED);
  }
  if (!res.body) throw new AnalysisError(`Analysis stream failed (${res.status}).`, ANALYSIS_STREAM_FAILED);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: AnalyseResponse | null = null;

  const handle = (payload: AnalysisStreamEvent) => {
    if (payload.kind === 'phase') {
      if (typeof payload.phaseId === 'number' && typeof payload.progress === 'number') {
        onPhase?.({
          phaseId: payload.phaseId,
          progress: payload.progress,
          live: payload.live,
          model: typeof payload.model === 'string' ? payload.model : undefined,
          phaseModels: phaseModelsOf(payload),
          ...runEngineOf(payload),
        });
      }
    } else if (payload.kind === 'log') {
      if (typeof payload.phaseId === 'number' && typeof payload.message === 'string') {
        onLog?.({ phaseId: payload.phaseId, message: payload.message });
      }
    } else if (payload.kind === 'heartbeat') {
      if (
        typeof payload.phaseId === 'number' &&
        typeof payload.receivedBytes === 'number' &&
        typeof payload.charsPerSec === 'number' &&
        typeof payload.elapsedMs === 'number' &&
        typeof payload.sinceLastChunkMs === 'number'
      ) {
        onHeartbeat?.({
          phaseId: payload.phaseId,
          receivedBytes: payload.receivedBytes,
          charsPerSec: payload.charsPerSec,
          elapsedMs: payload.elapsedMs,
          sinceLastChunkMs: payload.sinceLastChunkMs,
          chapterIndex: payload.chapterIndex,
        });
      }
    } else if (payload.kind === 'cast-update') {
      if (Array.isArray(payload.characters)) {
        onCastUpdate?.({ characters: payload.characters });
      }
    } else if (payload.kind === 'eta') {
      if (typeof payload.remainingMs === 'number') {
        onEta?.({ remainingMs: payload.remainingMs });
      }
    } else if (payload.kind === 'chapter-failed') {
      if (typeof payload.chapterId === 'number' && typeof payload.message === 'string') {
        onChapterFailed?.({
          chapterId: payload.chapterId,
          message: payload.message,
          code: payload.code,
          remediation: payload.remediation,
          phase: payload.phase,
        });
      }
    } else if (payload.kind === 'chapter-resolved') {
      if (typeof payload.chapterId === 'number') {
        onChapterResolved?.({ chapterId: payload.chapterId });
      }
    } else if (payload.kind === 'throttle') {
      if (
        typeof payload.phaseId === 'number' &&
        typeof payload.chapterIndex === 'number' &&
        typeof payload.model === 'string' &&
        typeof payload.waitMs === 'number' &&
        (payload.reason === 'rpm' ||
          payload.reason === 'tpm' ||
          payload.reason === 'rpd' ||
          payload.reason === 'retry-after')
      ) {
        onThrottle?.({
          phaseId: payload.phaseId,
          chapterIndex: payload.chapterIndex,
          model: payload.model,
          waitMs: payload.waitMs,
          reason: payload.reason,
        });
      }
    } else if (payload.kind === 'series-prior') {
      if (typeof payload.count === 'number' && Array.isArray(payload.names)) {
        onSeriesPrior?.({
          count: payload.count,
          names: payload.names.filter((n): n is string => typeof n === 'string'),
        });
      }
    } else if (payload.kind === 'warning') {
      if (payload.code && payload.message) {
        onWarning?.({ code: payload.code, message: payload.message });
      }
    } else if (payload.kind === 'result' && payload.response) {
      result = payload.response;
    } else if (payload.kind === 'error') {
      throw withDraining(
        new AnalysisError(
          payload.message || 'Analysis failed.',
          payload.code ?? 'unknown',
          payload.detail,
          payload.prevCharCount,
          payload.nextCharCount,
          payload.remediation,
          payload.fixes,
        ),
        (payload as { draining?: unknown }).draining,
      );
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines = raw
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6));
      if (!dataLines.length) continue;
      const payload = JSON.parse(dataLines.join('\n')) as AnalysisStreamEvent;
      handle(payload);
    }
  }

  if (!result) throw new AnalysisError('Analysis stream ended without a result event.', ANALYSIS_STREAM_NO_RESULT);
  return result;
}

/* Shared 'phase' progress-event shape for the three substage SSE clients
   below (detect-emotions, detect-instruct, script-review) — they all stream
   the same server-side phase event and previously duplicated both this type
   and its defensive parsing three times over. */
export interface SubstagePhaseEvent {
  progress: number;
  label?: string;
  chapterId?: number;
  chapterIndex?: number;
  totalChapters?: number;
  estRemainingMs?: number;
  model?: string;
  engine?: AnalysisEngine;
  activityState?: 'loading' | 'waiting' | 'streaming';
  fallbackReason?: string;
}
export function parseSubstagePhaseEvent(p: Record<string, unknown>): SubstagePhaseEvent | null {
  if (typeof p.progress !== 'number') return null;
  return {
    progress: p.progress,
    label: typeof p.label === 'string' ? p.label : undefined,
    chapterId: typeof p.chapterId === 'number' ? p.chapterId : undefined,
    chapterIndex: typeof p.chapterIndex === 'number' ? p.chapterIndex : undefined,
    totalChapters: typeof p.totalChapters === 'number' ? p.totalChapters : undefined,
    estRemainingMs: typeof p.estRemainingMs === 'number' ? p.estRemainingMs : undefined,
    model: typeof p.model === 'string' ? p.model : undefined,
    engine: p.engine === 'local' || p.engine === 'gemini' || p.engine === 'openai' ? p.engine : undefined,
    activityState:
      p.activityState === 'loading' || p.activityState === 'waiting' || p.activityState === 'streaming'
        ? p.activityState
        : undefined,
    fallbackReason: typeof p.fallbackReason === 'string' ? p.fallbackReason : undefined,
  };
}

/* fs-33 — emotion-only backfill stream. Mirrors realAnalyseManuscript's SSE
   reader. Emits per-chapter progress + annotation batches; the caller applies
   them to the manuscript store (fill-only-empty) and persists them. */
export interface DetectEmotionsOpts {
  signal?: AbortSignal;
  model?: string;
  chapterId?: number; // fs-35 — scope the pass to one chapter
  onPhase?: (e: SubstagePhaseEvent) => void;
  onThrottle?: (e: { chapterId: number; waitMs: number; reason: string }) => void;
  onAnnotation?: (e: {
    chapterId: number;
    annotations: Array<{ sentenceId: number; emotion: string }>;
  }) => void;
  onChapterFailed?: (e: { chapterId: number; message: string }) => void;
}
export interface DetectEmotionsResult {
  annotatedChapters: number;
  totalAnnotations: number;
}
export class DetectEmotionsError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'DetectEmotionsError';
  }
}

async function realDetectEmotions(
  bookId: string,
  { signal, model, chapterId, onPhase, onThrottle, onAnnotation, onChapterFailed }: DetectEmotionsOpts = {},
): Promise<DetectEmotionsResult> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/annotate-emotion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(model !== undefined ? { model } : {}),
      ...(chapterId !== undefined ? { chapterId } : {}),
    }),
    signal,
  });
  if (res.status === 404) throw new DetectEmotionsError('Book not found.', 'not_found');
  if (!res.ok || !res.body) throw new Error(`Detect-emotions stream failed (${res.status}).`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: DetectEmotionsResult | null = null;

  const handle = (p: Record<string, unknown>) => {
    switch (p.kind) {
      case 'phase': {
        const phaseEvent = parseSubstagePhaseEvent(p);
        if (phaseEvent) onPhase?.(phaseEvent);
        break;
      }
      case 'throttle':
        if (typeof p.chapterIndex === 'number' && typeof p.waitMs === 'number') {
          onThrottle?.({
            chapterId: p.chapterIndex,
            waitMs: p.waitMs,
            reason: String(p.reason ?? ''),
          });
        }
        break;
      case 'annotation':
        if (typeof p.chapterId === 'number' && Array.isArray(p.annotations)) {
          onAnnotation?.({
            chapterId: p.chapterId,
            annotations: p.annotations as Array<{ sentenceId: number; emotion: string }>,
          });
        }
        break;
      case 'result':
        result = {
          annotatedChapters: typeof p.annotatedChapters === 'number' ? p.annotatedChapters : 0,
          totalAnnotations: typeof p.totalAnnotations === 'number' ? p.totalAnnotations : 0,
        };
        break;
      case 'chapter-failed':
        if (typeof p.chapterId === 'number') {
          onChapterFailed?.({
            chapterId: p.chapterId,
            message: typeof p.message === 'string' ? p.message : 'Chapter annotation failed.',
          });
        }
        break;
      case 'error':
        throw new DetectEmotionsError(
          typeof p.message === 'string' ? p.message : 'Emotion detection failed.',
          typeof p.code === 'string' ? p.code : 'unknown',
        );
      /* heartbeat is advisory — ignored by the client. */
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines = raw
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6));
      if (!dataLines.length) continue;
      handle(JSON.parse(dataLines.join('\n')) as Record<string, unknown>);
    }
  }

  if (!result) throw new Error('Detect-emotions stream ended without a result event.');
  return result;
}

async function mockDetectEmotions(
  _bookId: string,
  { onPhase, onAnnotation, onChapterFailed: _onChapterFailed, chapterId }: DetectEmotionsOpts = {},
): Promise<DetectEmotionsResult> {
  await wait(60);
  if (typeof chapterId === 'number') {
    onPhase?.({ progress: 0.5, label: 'Detecting emotions', chapterId, chapterIndex: 1, totalChapters: 1 });
    onAnnotation?.({ chapterId, annotations: [{ sentenceId: 1, emotion: 'excited' }] });
    await wait(300);
    onPhase?.({ progress: 1, label: 'Done' });
    return { annotatedChapters: 1, totalAnnotations: 1 };
  }
  onPhase?.({ progress: 0.25, label: 'Detecting emotions', chapterId: 1, chapterIndex: 1, totalChapters: 2 });
  await wait(500);
  onPhase?.({ progress: 0.5, label: 'Detecting emotions', chapterId: 1, chapterIndex: 1, totalChapters: 2 });
  onAnnotation?.({ chapterId: 1, annotations: [{ sentenceId: 1, emotion: 'excited' }] });
  await wait(500);
  onPhase?.({
    progress: 0.85,
    label: 'Detecting emotions',
    chapterId: 2,
    chapterIndex: 2,
    totalChapters: 2,
    estRemainingMs: 15_000,
  });
  await wait(500);
  onPhase?.({ progress: 1, label: 'Done' });
  return { annotatedChapters: 1, totalAnnotations: 1 };
}

/* fs-57 — Stage-3 instruct-annotation SSE stream. Mirrors realDetectEmotions'
   SSE reader. Emits per-chapter annotation batches; the caller applies them
   via applyDetectedInstruct (fill-only-empty, manual edits always win). */
export interface DetectInstructOpts {
  signal?: AbortSignal;
  model?: string;
  chapterId?: number; // fs-35 — scope the pass to one chapter
  onPhase?: (e: SubstagePhaseEvent) => void;
  onThrottle?: (e: { chapterId: number; waitMs: number; reason: string }) => void;
  onAnnotation?: (e: {
    chapterId: number;
    annotations: Array<{ sentenceId: number; text?: string; instruct?: string; vocalization?: boolean }>;
  }) => void;
  onChapterFailed?: (e: { chapterId: number; message: string }) => void;
}
export interface DetectInstructResult {
  annotatedChapters: number;
  totalAnnotations: number;
}
export class DetectInstructError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'DetectInstructError';
  }
}

async function realDetectInstruct(
  bookId: string,
  { signal, model, chapterId, onPhase, onThrottle, onAnnotation, onChapterFailed }: DetectInstructOpts = {},
): Promise<DetectInstructResult> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/instruct-annotation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(model !== undefined ? { model } : {}),
      ...(chapterId !== undefined ? { chapterId } : {}),
    }),
    signal,
  });
  if (res.status === 404) throw new DetectInstructError('Book not found.', 'not_found');
  if (!res.ok || !res.body) throw new Error(`Detect-instruct stream failed (${res.status}).`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: DetectInstructResult | null = null;

  const handle = (p: Record<string, unknown>) => {
    switch (p.kind) {
      case 'phase': {
        const phaseEvent = parseSubstagePhaseEvent(p);
        if (phaseEvent) onPhase?.(phaseEvent);
        break;
      }
      case 'throttle':
        if (typeof p.chapterIndex === 'number' && typeof p.waitMs === 'number') {
          onThrottle?.({
            chapterId: p.chapterIndex,
            waitMs: p.waitMs,
            reason: String(p.reason ?? ''),
          });
        }
        break;
      case 'annotation':
        if (typeof p.chapterId === 'number' && Array.isArray(p.annotations)) {
          onAnnotation?.({
            chapterId: p.chapterId,
            annotations: p.annotations as Array<{
              sentenceId: number;
              text?: string;
              instruct?: string;
              vocalization?: boolean;
            }>,
          });
        }
        break;
      case 'result':
        result = {
          annotatedChapters: typeof p.annotatedChapters === 'number' ? p.annotatedChapters : 0,
          totalAnnotations: typeof p.totalAnnotations === 'number' ? p.totalAnnotations : 0,
        };
        break;
      case 'chapter-failed':
        if (typeof p.chapterId === 'number') {
          onChapterFailed?.({
            chapterId: p.chapterId,
            message: typeof p.message === 'string' ? p.message : 'Chapter annotation failed.',
          });
        }
        break;
      case 'error':
        throw new DetectInstructError(
          typeof p.message === 'string' ? p.message : 'Instruct detection failed.',
          typeof p.code === 'string' ? p.code : 'unknown',
        );
      /* heartbeat is advisory — ignored by the client. */
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines = raw
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6));
      if (!dataLines.length) continue;
      handle(JSON.parse(dataLines.join('\n')) as Record<string, unknown>);
    }
  }

  if (!result) throw new Error('Detect-instruct stream ended without a result event.');
  return result;
}

async function mockDetectInstruct(
  _bookId: string,
  { onPhase, onAnnotation, onChapterFailed: _onChapterFailed, chapterId }: DetectInstructOpts = {},
): Promise<DetectInstructResult> {
  await wait(60);
  if (typeof chapterId === 'number') {
    onPhase?.({ progress: 0.5, label: 'Detecting instruct', chapterId, chapterIndex: 1, totalChapters: 1 });
    onAnnotation?.({ chapterId, annotations: [{ sentenceId: 1, instruct: 'warm' }] });
    await wait(300);
    onPhase?.({ progress: 1, label: 'Done' });
    return { annotatedChapters: 1, totalAnnotations: 1 };
  }
  onPhase?.({ progress: 0.25, label: 'Detecting instruct', chapterId: 1, chapterIndex: 1, totalChapters: 2 });
  await wait(500);
  onAnnotation?.({
    chapterId: 1,
    annotations: [{ sentenceId: 1, text: '[laughs]', instruct: 'warm, amused', vocalization: true }],
  });
  await wait(400);
  onPhase?.({
    progress: 0.85,
    label: 'Detecting instruct',
    chapterId: 2,
    chapterIndex: 2,
    totalChapters: 2,
    estRemainingMs: 15_000,
  });
  await wait(400);
  onPhase?.({ progress: 1, label: 'Done' });
  return { annotatedChapters: 2, totalAnnotations: 1 };
}

/* fs-58 — LLM script-review SSE stream. Mirrors realDetectEmotions' SSE
   reader. Emits per-chapter op batches; the caller applies them via
   script-review-apply.ts. */
export interface ReviewScriptOpts {
  chapterId?: number;
  model?: string;
  /** Chapters whose saved suggestions the server drops when the first chapter is reviewed (#7130). */
  discardChapterIds?: number[];
  signal?: AbortSignal;
  onPhase?: (e: SubstagePhaseEvent) => void;
  onThrottle?: (e: { chapterId: number; waitMs: number; reason: string }) => void;
  onOps?: (e: { chapterId: number; ops: import('./script-review-apply').ReviewOp[] }) => void;
  onChapterFailed?: (e: { chapterId: number; message: string; code?: string }) => void;
  onCheckpoint?: (ev: { chapterId: number; version: number }) => void;
  onHeartbeat?: (ev: { chapterId: number; streaming: boolean }) => void;
}
export interface ReviewScriptResult {
  reviewedChapters: number;
  totalOps: number;
}
export class ReviewScriptError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'ReviewScriptError';
  }
}

async function realReviewScript(
  bookId: string,
  { chapterId, model, discardChapterIds, signal, onPhase, onThrottle, onOps, onChapterFailed, onCheckpoint, onHeartbeat }: ReviewScriptOpts = {},
): Promise<ReviewScriptResult> {
  const body: Record<string, unknown> = {};
  if (chapterId !== undefined) body.chapterId = chapterId;
  if (model !== undefined) body.model = model;
  if (discardChapterIds !== undefined) body.discardChapterIds = discardChapterIds;
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/script-review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 404) throw new ReviewScriptError('Book not found.', 'not_found');
  /* #7130 -- an analysis is running: the server's sentence says so. */
  if (res.status === 409) {
    const refused = (await res.json().catch(() => null)) as { code?: string; error?: string } | null;
    if (refused?.code === 'book_busy' && refused.error) {
      throw new ReviewScriptError(refused.error, refused.code);
    }
  }
  if (!res.ok || !res.body) throw new Error(`Script-review stream failed (${res.status}).`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let result: ReviewScriptResult | null = null;

  const handle = (p: Record<string, unknown>) => {
    switch (p.kind) {
      case 'phase': {
        const phaseEvent = parseSubstagePhaseEvent(p);
        if (phaseEvent) onPhase?.(phaseEvent);
        break;
      }
      case 'throttle':
        if (typeof p.chapterIndex === 'number' && typeof p.waitMs === 'number') {
          onThrottle?.({
            chapterId: p.chapterIndex,
            waitMs: p.waitMs,
            reason: String(p.reason ?? ''),
          });
        }
        break;
      case 'ops':
        if (typeof p.chapterId === 'number' && Array.isArray(p.ops)) {
          onOps?.({
            chapterId: p.chapterId,
            ops: p.ops as import('./script-review-apply').ReviewOp[],
          });
        }
        break;
      case 'chapter-failed':
        if (typeof p.chapterId === 'number') {
          onChapterFailed?.({
            chapterId: p.chapterId,
            message: typeof p.message === 'string' ? p.message : 'Chapter review failed.',
            ...(typeof p.code === 'string' ? { code: p.code } : {}),
          });
        }
        break;
      case 'checkpoint':
        if (typeof p.chapterId === 'number' && typeof p.version === 'number') {
          onCheckpoint?.({ chapterId: p.chapterId, version: p.version });
        }
        break;
      case 'heartbeat':
        if (typeof p.chapterIndex === 'number') {
          onHeartbeat?.({ chapterId: p.chapterIndex, streaming: typeof p.receivedBytes === 'number' });
        }
        break;
      case 'result':
        result = {
          reviewedChapters: typeof p.reviewedChapters === 'number' ? p.reviewedChapters : 0,
          totalOps: typeof p.totalOps === 'number' ? p.totalOps : 0,
        };
        break;
      case 'error':
        throw new ReviewScriptError(
          typeof p.message === 'string' ? p.message : 'Script review failed.',
          typeof p.code === 'string' ? p.code : 'unknown',
        );
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const dataLines = raw
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6));
      if (!dataLines.length) continue;
      handle(JSON.parse(dataLines.join('\n')) as Record<string, unknown>);
    }
  }

  if (!result) throw new Error('Script-review stream ended without a result event.');
  return result;
}

/* Task 15 — a tiny sessionStorage-backed shim so mock mode's GET /state can
   report real running/ledger state across a `page.reload()`. e2e always runs
   mock mode (playwright.config.ts never talks to the real Node backend), so
   without this the reload-survival specs this whole plan exists to prove
   would have nothing genuine to assert against — the real ledger lives
   server-side (server/src/workspace/script-review-ledger.ts) and is
   unreachable from a client-only mock. Scoped to sessionStorage (not
   localStorage) so state doesn't leak across tabs/runs; each Playwright test
   gets a fresh browser context, so this starts empty for every test that
   doesn't explicitly drive it — no behavior change for existing specs. */
interface MockScriptReviewState {
  running: { lastPhase: SubstagePhaseEvent } | null;
  entries: Record<string, LedgerEntryDTO>;
}

export function mockScriptReviewKey(bookId: string): string {
  return `mock-script-review:${bookId}`;
}

function readMockScriptReviewState(bookId: string): MockScriptReviewState {
  try {
    const raw = sessionStorage.getItem(mockScriptReviewKey(bookId));
    if (raw) return JSON.parse(raw) as MockScriptReviewState;
  } catch {
    // corrupt/unavailable storage — fall through to empty state
  }
  return { running: null, entries: {} };
}

function writeMockScriptReviewState(bookId: string, state: MockScriptReviewState): void {
  try {
    sessionStorage.setItem(mockScriptReviewKey(bookId), JSON.stringify(state));
  } catch {
    // sessionStorage unavailable — the mock degrades to its old stateless
    // behavior, which is still correct, just not reload-durable.
  }
}

/* fs-58 follow-up (#1496) — mock-mode dedup registry. Mock mode has no server
   job registry, so without this a hydration effect re-firing mid-review (nav
   away + back) would start a SECOND racing timeline for the same book. Each
   live run is one entry; a concurrent caller JOINS it (replaying accumulated
   ops/checkpoints, then subscribing to live events) instead of starting a
   second run. The entry object reference IS the per-run identity used for
   cancellation. Lives only within one JS context — sessionStorage remains the
   durable cross-reload snapshot. */
interface InFlightMockReview {
  subscribers: Set<ReviewScriptOpts>;
  opsAccum: Record<number, import('./script-review-apply').ReviewOp[]>;
  versionAccum: Record<number, number>;
  promise: Promise<ReviewScriptResult>;
}
const inFlightMockReviews = new Map<string, InFlightMockReview>();

/** Test-only: clear the in-flight mock-review registry. MUST be called in
    lockstep with sessionStorage.clear() in a test beforeEach (see the dedup
    design spec) — clearing one but not the other manufactures an inconsistent
    registry-empty + sessionStorage-running state the design assumes is
    impossible in-context. */
export function _resetMockScriptReviewInFlight(): void {
  inFlightMockReviews.clear();
}

export async function mockReviewScript(bookId: string, opts: ReviewScriptOpts = {}): Promise<ReviewScriptResult> {
  const existing = inFlightMockReviews.get(bookId);
  if (existing) {
    /* JOIN — replay what this caller missed, faithfully mirroring the real
       server's attachSubscriber replay. attachToRunningReview (script-review
       -thunk.ts) deliberately does NOT seed allOps/versionByChapter from the
       state snapshot; it relies on the join replaying every already-emitted
       ops/checkpoint through these callbacks. Replay from the accumulated
       state (not an ordered log) is faithful: the joiner only pushes ops into
       its own allOps and takes the last version per chapter. NO await between
       replay and subscribe, so no live emit can interleave and be missed. */
    for (const [chIdStr, ops] of Object.entries(existing.opsAccum)) {
      // Snapshot copy — opsAccum[chId] is a live array a subsequent noteOps
      // call keeps pushing into; handing out the reference itself would let
      // a later live push silently mutate an already-replayed event's ops.
      opts.onOps?.({ chapterId: Number(chIdStr), ops: [...ops] });
    }
    for (const [chIdStr, version] of Object.entries(existing.versionAccum)) {
      opts.onCheckpoint?.({ chapterId: Number(chIdStr), version });
    }
    existing.subscribers.add(opts);
    try {
      return await existing.promise;
    } finally {
      existing.subscribers.delete(opts);
    }
  }

  /* START — register BEFORE running (no await before set()), so the body can
     reference `entry` for identity/accumulators and the first throwIfCancelled
     (which only runs after the first await) always sees this entry. The
     placeholder promise is assigned on the very next line; the body never
     reads entry.promise. */
  const entry: InFlightMockReview = {
    subscribers: new Set([opts]),
    opsAccum: {},
    versionAccum: {},
    promise: undefined as unknown as Promise<ReviewScriptResult>,
  };
  inFlightMockReviews.set(bookId, entry);
  if (opts.discardChapterIds) void mockDiscardScriptReview(bookId, opts.discardChapterIds);
  entry.promise = runMockReviewTimeline(bookId, entry);
  try {
    return await entry.promise;
  } finally {
    // Evict only if still the current entry — a cancel (which evicts) followed
    // by a fresh run may have replaced us; never evict a successor.
    if (inFlightMockReviews.get(bookId) === entry) inFlightMockReviews.delete(bookId);
  }
}

async function runMockReviewTimeline(bookId: string, entry: InFlightMockReview): Promise<ReviewScriptResult> {
  /* fs-58 follow-up (#1481) — a resumed reattach (mockAttachScriptReview after
     a reload) delegates back here with progress already recorded; without the
     alreadyAt guards below, resuming from 85% would restart the pill at 25%. A
     fresh run has running:null, so alreadyAt is 0 and every guard is a no-op. */
  const alreadyAt = readMockScriptReviewState(bookId).running?.lastPhase.progress ?? 0;

  const emitPhase = (p: SubstagePhaseEvent) => {
    for (const s of entry.subscribers) s.onPhase?.(p);
  };
  const notePhase = (phase: SubstagePhaseEvent) => {
    writeMockScriptReviewState(bookId, {
      running: { lastPhase: phase },
      entries: readMockScriptReviewState(bookId).entries,
    });
    emitPhase(phase);
  };
  const noteOps = (chId: number, ops: import('./script-review-apply').ReviewOp[]) => {
    (entry.opsAccum[chId] ??= []).push(...ops);
    // Hand each subscriber its OWN array copy (matches the join-replay path's
    // `[...ops]`) — with ≥2 live subscribers, sharing one reference would let a
    // subscriber that mutated it in place corrupt what a sibling already read.
    for (const s of entry.subscribers) s.onOps?.({ chapterId: chId, ops: [...ops] });
  };
  const noteCheckpoint = (chId: number, version: number) => {
    entry.versionAccum[chId] = version;
    for (const s of entry.subscribers) s.onCheckpoint?.({ chapterId: chId, version });
  };
  /* Cancellation is now keyed on entry-object IDENTITY, not the shared
     sessionStorage running flag (#1496): mockCancelScriptReview evicts this
     book's entry, and a fresh run registers a different entry — either way
     `get(bookId) !== entry` here, so a still-alive cancelled run can't be
     resurrected by a fresh run re-writing running non-null. */
  const throwIfCancelled = () => {
    if (inFlightMockReviews.get(bookId) !== entry) {
      throw new ReviewScriptError('Review cancelled.', 'cancelled');
    }
  };

  /* Mark active synchronously before the first await — PERSISTENCE ONLY now
     (cancellation is entry-identity based). Keeps mockGetScriptReviewState and
     a reload within the first tick observing a running job. Runs before any
     await, so no concurrently-dispatched cancel can interleave before it. */
  writeMockScriptReviewState(bookId, {
    running: { lastPhase: { progress: alreadyAt, label: 'Reviewing script' } },
    entries: readMockScriptReviewState(bookId).entries,
  });

  await wait(60);
  throwIfCancelled();
  if (alreadyAt < 0.25) {
    onPhaseLoadingTick(emitPhase);
    notePhase({
      progress: 0.25,
      label: 'Reviewing script',
      chapterId: 1,
      chapterIndex: 1,
      totalChapters: 3,
      activityState: 'waiting',
      model: 'qwen3.5:9b',
      engine: 'local',
    });
  }
  await wait(500);
  throwIfCancelled();
  if (alreadyAt < 0.5) {
    notePhase({ progress: 0.5, label: 'Reviewing script', chapterId: 3, chapterIndex: 2, totalChapters: 3, estRemainingMs: 20_000 });
  }
  await wait(500);
  throwIfCancelled();
  if (alreadyAt < 0.85) {
    notePhase({ progress: 0.85, label: 'Reviewing script', chapterId: 3, chapterIndex: 3, totalChapters: 3, estRemainingMs: 5_000 });
  }
  await wait(400);
  throwIfCancelled();
  // One streaming heartbeat so the streaming timer has data before ops land.
  for (const s of entry.subscribers) s.onHeartbeat?.({ chapterId: 3, streaming: true });
  /* fs-58 Unit A: strip_tag on ch3 sentence 1. */
  noteOps(3, [{ id: 1, op: 'strip_tag', newText: 'x', rationale: 'tag' }]);
  noteCheckpoint(3, 1);
  /* validate_instruct: strip_tag + validate_instruct on ch1 sentence 1. */
  noteOps(1, [
    { id: 1, op: 'strip_tag', newText: 'x', rationale: 'tag' },
    { id: 1, op: 'validate_instruct', newInstruct: 'a calm tone', rationale: 'contradicts the line' },
  ]);
  noteCheckpoint(1, 1);
  /* Progressive emission (#1496): yield here so a concurrent attach lands with
     ch3 + ch1 already accumulated and exercises the join REPLAY path, instead
     of every op arriving in one synchronous burst (which would make replay
     dead code and its test self-certifying). Also better models a real review
     that checkpoints chapters progressively. */
  await wait(200);
  throwIfCancelled();
  /* fs-58 Unit B: off-roster reattribute on ch3 sentence 3, flag_nonstory on
     ch3 sentence 15. Both default OFF in the diff modal. */
  noteOps(3, [
    { id: 3, op: 'reattribute', proposed: { name: 'Ferra', gender: 'female' }, rationale: 'speaker not in cast' },
    { id: 15, op: 'flag_nonstory', rationale: 'page number artefact' },
  ]);
  noteCheckpoint(3, 2);

  /* Finalize: fold this run's ops/versions into the ledger and clear running. */
  const entries: Record<string, LedgerEntryDTO> = { ...readMockScriptReviewState(bookId).entries };
  for (const [chIdStr, ops] of Object.entries(entry.opsAccum)) {
    entries[chIdStr] = {
      manuscriptId: bookId,
      version: entry.versionAccum[Number(chIdStr)] ?? 1,
      // ReviewOp[] -> LedgerEntryDTO['ops'] (openapi's deliberately-loose
      // {[key: string]: unknown}[]) — same unknown bounce as elsewhere here.
      ops: ops as unknown as LedgerEntryDTO['ops'],
      selected: {},
      completedAt: new Date().toISOString(),
    };
  }
  writeMockScriptReviewState(bookId, { running: null, entries });

  return { reviewedChapters: 1, totalOps: 5 };
}

/* fs-58 heartbeat follow-up — a transient "loading the model" tick so the
   popover renders before the first real chapter tick. NOT persisted via
   notePhase (that would clobber the running.lastPhase.progress a reattach
   reads back), so a reload never sees this as the last-known phase. */
function onPhaseLoadingTick(emitPhase: (p: SubstagePhaseEvent) => void): void {
  emitPhase({ progress: 0, label: 'Loading model', activityState: 'loading', engine: 'local', model: 'qwen3.5:9b' });
}

// Finding 3 (PR review round 5): sourced from the generated
// ScriptReviewLedgerEntry/ScriptReviewRunningJob schemas (openapi.yaml's
// "Script review persistence" section) instead of hand-written duplicates —
// mirrors this file's existing ApiComponents['schemas'][...] pattern (see
// MergeSuggestion above). `ScriptReviewStateResponse` itself is declared in
// openapi.yaml as a flat object (`required: [kind, entries]`, `running`
// always optional) rather than a `oneOf`+`discriminator`, so
// openapi-typescript can't generate a true discriminated union for it —
// composing the union by hand here, out of the two generated leaf schemas,
// keeps the `kind === 'running'` narrowing this file's callers rely on
// (state.running being definitely present) without hand-duplicating the
// leaf shapes themselves.
export type LedgerEntryDTO = ApiComponents['schemas']['ScriptReviewLedgerEntry'];
export type ScriptReviewStateDTO =
  | {
      kind: 'running';
      // Finding 6 (PR review round 4): two different chapters' single-chapter
      // reviews can legitimately run concurrently for the same book — report
      // ALL of them, not just the first match (see the server-side comment
      // in server/src/routes/script-review.ts's GET /state handler).
      running: ApiComponents['schemas']['ScriptReviewRunningJob'][];
      entries: Record<string, LedgerEntryDTO>;
    }
  | { kind: 'ledger'; entries: Record<string, LedgerEntryDTO> };

async function realGetScriptReviewState(bookId: string): Promise<ScriptReviewStateDTO> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/script-review/state`, { method: 'GET' });
  if (!res.ok) throw new Error(`Failed to load script-review state (${res.status}).`);
  return res.json();
}

async function realDiscardScriptReview(bookId: string, chapterIds: number[]): Promise<void> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/script-review/discard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chapterIds }),
  });
  if (!res.ok) throw new Error(`Failed to discard script-review findings (${res.status}).`);
}

async function realResolveScriptReviewOps(
  bookId: string,
  params: { chapterId: number; version: number; appliedOpKeys: string[] },
): Promise<{ ok: boolean }> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/script-review/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) throw new Error(`Failed to resolve script-review ops (${res.status}).`);
  return res.json();
}

async function realPatchScriptReviewSelection(
  bookId: string,
  params: { chapterId: number; version: number; selected: Record<string, boolean> },
): Promise<{ ok: boolean }> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/script-review/selection`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) throw new Error(`Failed to sync script-review selection (${res.status}).`);
  return res.json();
}

export interface CancelScriptReviewResult {
  ok: boolean;
  cancelled: boolean;
}

async function realCancelScriptReview(bookId: string): Promise<CancelScriptReviewResult> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/script-review/cancel`, {
    method: 'POST',
  });
  if (!res.ok) throw new Error(`Failed to cancel script review (${res.status}).`);
  return res.json();
}

/* fs-58 follow-up (#1481) — a SEPARATE function from realReviewScript, not a
   shared call: it reuses the same fetch+reader SSE-parsing approach against
   the new /attach URL, but realReviewScript hardcodes
   `if (res.status === 404) throw new ReviewScriptError(...)` (line 3147),
   which is the wrong behavior here — a 404 means "no job to join," an
   expected, handled outcome (design spec §4.2), not a failure. */
async function realAttachScriptReview(
  bookId: string,
  { chapterId, signal, onPhase, onThrottle, onOps, onChapterFailed, onCheckpoint, onHeartbeat }: ReviewScriptOpts = {},
): Promise<ReviewScriptResult | null> {
  const body: Record<string, unknown> = {};
  if (chapterId !== undefined) body.chapterId = chapterId;
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/script-review/attach`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 404) return null;
  if (!res.ok || !res.body) throw new Error(`Script-review attach failed (${res.status}).`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let result: ReviewScriptResult | null = null;

  const handle = (p: Record<string, unknown>) => {
    switch (p.kind) {
      case 'phase': {
        const phaseEvent = parseSubstagePhaseEvent(p);
        if (phaseEvent) onPhase?.(phaseEvent);
        break;
      }
      case 'throttle':
        if (typeof p.chapterIndex === 'number' && typeof p.waitMs === 'number') {
          onThrottle?.({
            chapterId: p.chapterIndex,
            waitMs: p.waitMs,
            reason: String(p.reason ?? ''),
          });
        }
        break;
      case 'ops':
        if (typeof p.chapterId === 'number' && Array.isArray(p.ops)) {
          onOps?.({
            chapterId: p.chapterId,
            ops: p.ops as import('./script-review-apply').ReviewOp[],
          });
        }
        break;
      case 'chapter-failed':
        if (typeof p.chapterId === 'number') {
          onChapterFailed?.({
            chapterId: p.chapterId,
            message: typeof p.message === 'string' ? p.message : 'Chapter review failed.',
            ...(typeof p.code === 'string' ? { code: p.code } : {}),
          });
        }
        break;
      case 'checkpoint':
        if (typeof p.chapterId === 'number' && typeof p.version === 'number') {
          onCheckpoint?.({ chapterId: p.chapterId, version: p.version });
        }
        break;
      case 'heartbeat':
        if (typeof p.chapterIndex === 'number') {
          onHeartbeat?.({ chapterId: p.chapterIndex, streaming: typeof p.receivedBytes === 'number' });
        }
        break;
      case 'result':
        result = {
          reviewedChapters: typeof p.reviewedChapters === 'number' ? p.reviewedChapters : 0,
          totalOps: typeof p.totalOps === 'number' ? p.totalOps : 0,
        };
        break;
      case 'error':
        throw new ReviewScriptError(
          typeof p.message === 'string' ? p.message : 'Script review failed.',
          typeof p.code === 'string' ? p.code : 'unknown',
        );
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const dataLines = raw
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6));
      if (!dataLines.length) continue;
      handle(JSON.parse(dataLines.join('\n')) as Record<string, unknown>);
    }
  }

  if (!result) throw new Error('Script-review attach stream ended without a result event.');
  return result;
}

export async function mockGetScriptReviewState(bookId: string): Promise<ScriptReviewStateDTO> {
  const state = readMockScriptReviewState(bookId);
  if (state.running) {
    return { kind: 'running', running: [{ replay: { lastPhase: state.running.lastPhase } }], entries: state.entries };
  }
  return { kind: 'ledger', entries: state.entries };
}
async function mockDiscardScriptReview(bookId: string, chapterIds: number[]): Promise<void> {
  const state = readMockScriptReviewState(bookId);
  for (const id of chapterIds) delete state.entries[String(id)];
  writeMockScriptReviewState(bookId, state);
}
/* fs-58 persistence PR-review fix (Finding 2) — mirror the real server's
   resolveOps/patchSelection (server/src/workspace/script-review-ledger.ts)
   against the sessionStorage-backed mock ledger. The previous stubs ignored
   every parameter and never called writeMockScriptReviewState, so mock/e2e
   mode couldn't actually prove the reload-persistence guarantee: the caller
   would optimistically drop the op from the Redux bucket while the mock
   ledger still had it, and a reload would re-surface it as pending again.
   Exported (like mockCreateCharacter above) so api.test.ts can drive them
   directly without a live fetch. */
export async function mockResolveScriptReviewOps(
  bookId: string,
  params: { chapterId: number; version: number; appliedOpKeys: string[] },
): Promise<{ ok: boolean }> {
  const state = readMockScriptReviewState(bookId);
  const key = String(params.chapterId);
  const entry = state.entries[key];
  if (!entry || entry.version !== params.version) return { ok: false };
  const removed = new Set(params.appliedOpKeys);
  entry.ops = (entry.ops as Array<{ id: number; op: string }>).filter(
    (op) => !removed.has(`${params.chapterId}:${op.id}:${op.op}`),
  );
  for (const key2 of params.appliedOpKeys) delete entry.selected[key2];
  if (entry.ops.length === 0) {
    delete state.entries[key];
  } else {
    state.entries[key] = entry;
  }
  writeMockScriptReviewState(bookId, state);
  return { ok: true };
}
export async function mockPatchScriptReviewSelection(
  bookId: string,
  params: { chapterId: number; version: number; selected: Record<string, boolean> },
): Promise<{ ok: boolean }> {
  const state = readMockScriptReviewState(bookId);
  const key = String(params.chapterId);
  const entry = state.entries[key];
  if (!entry || entry.version !== params.version) return { ok: false };
  entry.selected = { ...entry.selected, ...params.selected };
  state.entries[key] = entry;
  writeMockScriptReviewState(bookId, state);
  return { ok: true };
}

export async function mockCancelScriptReview(bookId: string): Promise<CancelScriptReviewResult> {
  const state = readMockScriptReviewState(bookId);
  const cancelled = state.running !== null;
  // Kill the live run via entry-identity mismatch (#1496): a still-alive run's
  // next throwIfCancelled will see its entry gone (or replaced) and throw.
  inFlightMockReviews.delete(bookId);
  writeMockScriptReviewState(bookId, { running: null, entries: state.entries });
  return { ok: true, cancelled };
}

/* A running job in mock mode IS mockReviewScript's own promise, still in
   flight (there's no real detached server-side job to "join" — the mock's
   sessionStorage state is the only thing that outlives a page reload).
   Attaching therefore delegates straight to the SAME canned timeline,
   forwarding this caller's own onPhase/onOps/onCheckpoint — exactly what
   the pre-fs-58-follow-up code got for free by having attachToRunningReview
   call api.reviewScript on reattach. A version that only seeded onPhase
   once and returned immediately (an earlier draft of this function) would
   make Task 5's client-side reattach fallback fire almost instantly after
   a reload, which breaks e2e/script-review-persistence.spec.ts's existing
   "reloading mid-review resumes progress without resetting to 0%" test —
   that test polls the pill's percent for several seconds after reload and
   requires it to stay non-zero, which only holds if the reattached call
   keeps emitting fresh phase ticks until the timeline actually finishes. */
export async function mockAttachScriptReview(
  bookId: string,
  opts: ReviewScriptOpts = {},
): Promise<ReviewScriptResult | null> {
  const state = readMockScriptReviewState(bookId);
  if (!state.running) return null;
  return mockReviewScript(bookId, opts);
}

/* fs-34 — drop a designed Qwen emotion variant (route deletes the slot + .pt). */
async function realRemoveQwenVariant(
  bookId: string,
  characterId: string,
  emotion: string,
): Promise<{ castVoices?: CastVoice[] }> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(
      characterId,
    )}/emotion-variant/${encodeURIComponent(emotion)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Remove-variant failed (${res.status}).`);
  }
  return res.json();
}

async function mockRemoveQwenVariant(): Promise<{ castVoices?: CastVoice[] }> {
  await wait(50);
  return {};
}

async function realMatchVoices({ bookId, characters }: MatchArgs): Promise<VoiceMatchResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/voice-match`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ characters }),
  });
  if (!res.ok) throw new Error(`Voice match failed (${res.status}).`);
  return res.json();
}

async function realMergeCharacters({
  bookId,
  sourceId,
  targetId,
  confirmLastVoice,
}: MergeCharactersArgs): Promise<MergeCharactersResponse | LastVoiceAnswer> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/merge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceId, targetId, confirmLastVoice }),
  });
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    try {
      const body = (await res.json()) as {
        error?: string;
        code?: string;
        books?: number;
        unreadable?: boolean;
      };
      const asks = lastVoiceAnswer(body);
      if (asks) return asks;
      detail = body.error ?? '';
      code = body.code;
    } catch {
      /* not json */
    }
    /* R55 — `code` tells a `book_busy` refusal (an analysis holds the book) from a failure. */
    throw Object.assign(new Error(detail || `Character merge failed (${res.status}).`), { code });
  }
  return res.json();
}

export async function mockMergeCharacters({
  bookId,
  sourceId,
  targetId,
  confirmLastVoice,
}: MergeCharactersArgs): Promise<MergeCharactersResponse | LastVoiceAnswer> {
  /* Mock mode has no persisted cast — return an empty list so callers in a
     mocked environment can wire the call without crashing. Real merging is
     only meaningful against the workspace backend. */
  await wait(60);
  const lastVoice = confirmLastVoice
    ? undefined
    : mockLastVoice([{ bookId, characterId: sourceId }]);
  if (lastVoice) return { lastVoice };
  /* After the question, as on the server, which asks before it writes. #6866 — an e2e spec holds the request open with `window.__mockMergeHold`, mirroring the
     `window.__mockQaReportOverride` idiom. */
  if (typeof window !== 'undefined')
    await (window as unknown as { __mockMergeHold?: Promise<void> }).__mockMergeHold;
  void targetId;
  return { characters: [] };
}

/* ── Tier-2b diminutive merge-suggestions (Task 12) ─────────────────────── */

/* Module-level mutable list so accept/dismiss mock calls remove the pair and
   a subsequent listMergeSuggestions returns the updated state within a session. */
let mockMergeSuggestions: MergeSuggestion[] = [
  { sourceId: 'eliza', targetId: 'halloran', reason: 'Possible duplicate — same scene pattern' },
  { sourceId: 'marcus', targetId: 'halloran', reason: 'Possible duplicate — shared minor role' },
];

async function realListMergeSuggestions(bookId: string): Promise<MergeSuggestion[]> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/merge-suggestions`);
  if (!res.ok) throw new Error(`List merge-suggestions failed (${res.status}).`);
  const body = (await res.json()) as { suggestions: MergeSuggestion[] };
  return body.suggestions;
}

async function mockListMergeSuggestions(_bookId: string): Promise<MergeSuggestion[]> {
  await wait(40);
  return [...mockMergeSuggestions];
}

/* #4031 M7 — the accept answers the merged cast (openapi); `characters` is optional
   here only because the mock has no cast to return. */
export interface AcceptMergeSuggestionResponse {
  characters?: Character[];
  mergeRevisions?: MergeRevisions;
  followers?: ApiComponents['schemas']['VoiceFollowers'];
}

async function realAcceptMergeSuggestion(
  bookId: string,
  sourceId: string,
  targetId: string,
  opts?: { confirmLastVoice: true },
): Promise<AcceptMergeSuggestionResponse | LastVoiceAnswer> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/merge-suggestions/accept`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId, targetId, ...opts }),
    },
  );
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    try {
      const body = (await res.json()) as {
        error?: string;
        code?: string;
        books?: number;
        unreadable?: boolean;
      };
      const asks = lastVoiceAnswer(body);
      if (asks) return asks;
      detail = body.error ?? '';
      code = body.code;
    } catch {
      /* not json */
    }
    /* R55 — `code` tells a `book_busy` refusal (an analysis holds the book) from a failure. */
    throw Object.assign(new Error(detail || `Accept merge-suggestion failed (${res.status}).`), { code });
  }
  return res.json();
}

export async function mockAcceptMergeSuggestion(
  bookId: string,
  sourceId: string,
  targetId: string,
  opts?: { confirmLastVoice: true },
): Promise<AcceptMergeSuggestionResponse | LastVoiceAnswer> {
  await wait(60);
  const lastVoice = opts?.confirmLastVoice
    ? undefined
    : mockLastVoice([{ bookId, characterId: sourceId }]);
  if (lastVoice) return { lastVoice };
  mockMergeSuggestions = mockMergeSuggestions.filter(
    (s) => !(s.sourceId === sourceId && s.targetId === targetId),
  );
  return {};
}

async function realDismissMergeSuggestion(
  bookId: string,
  sourceId: string,
  targetId: string,
): Promise<void> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/merge-suggestions/dismiss`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId, targetId }),
    },
  );
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Dismiss merge-suggestion failed (${res.status}).`);
  }
}

async function mockDismissMergeSuggestion(
  _bookId: string,
  sourceId: string,
  targetId: string,
): Promise<void> {
  await wait(60);
  mockMergeSuggestions = mockMergeSuggestions.filter(
    (s) => !(s.sourceId === sourceId && s.targetId === targetId),
  );
}

async function realSeriesPatchCharacter({
  bookId,
  characterId,
  patch,
}: SeriesPatchCharacterArgs): Promise<SeriesPatchCharacterResponse> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/series-patch`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  );
  /* 200 = all updated; 207 = partial success. Both carry a body with
     { updated, failed } — the caller decides what to surface. Other
     non-OK statuses throw so the catch-side error toast fires. */
  if (res.status !== 200 && res.status !== 207) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Series patch failed (${res.status}).`);
  }
  return res.json();
}

async function mockSeriesPatchCharacter({
  bookId,
  characterId,
}: SeriesPatchCharacterArgs): Promise<SeriesPatchCharacterResponse> {
  /* Mock mode: pretend the patch landed on the source book only. The
     design-system environment has no persisted workspace to propagate
     to. Tests that exercise the propagation toast stub this method
     directly. */
  await wait(60);
  return {
    updated: [{ bookId, bookTitle: bookId, characterId }],
    failed: [],
  };
}

async function realUnlinkAlias({
  bookId,
  sourceCharacterId,
  aliasName,
}: UnlinkAliasArgs): Promise<UnlinkAliasResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/unlink-alias`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceCharacterId, aliasName }),
  });
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      detail = body.error ?? '';
      code = body.code;
    } catch {
      /* not json */
    }
    /* R57 — `code` tells a `book_busy` refusal (an analysis holds the book) from a failure. */
    throw Object.assign(new Error(detail || `Unlink alias failed (${res.status}).`), { code });
  }
  return res.json();
}

async function mockUnlinkAlias({ aliasName }: UnlinkAliasArgs): Promise<UnlinkAliasResponse> {
  /* Mock mode is stateless on the cast side — the redux store holds the
     authoritative shape, and the layout's onUnlinkAlias handler dispatches
     a delta reducer with the response. So all we need to do is mint the
     standalone-character shape; the reducer applies it locally + prunes
     the alias off the source it already knows about.

     impactedChapters is intentionally empty: building a meaningful list
     would require carrying around a parallel chapter-cast snapshot in the
     mock, which doesn't pay for itself. The Reassign Lines modal handles
     the empty-list case gracefully (its own empty-state copy + Close
     button are all that's needed). */
  await wait(60);
  const displayName = aliasName.trim();
  if (!displayName) throw new Error('Alias name cannot be empty.');
  const baseId =
    displayName
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'unnamed';
  const newCharacter: Character = {
    id: baseId,
    name: displayName,
    role: 'character',
    color: 'narrator',
    voiceState: 'generated',
  };
  return { newCharacter, impactedChapters: [] };
}

async function realAddAlias({
  bookId,
  characterId,
  aliasName,
}: AddAliasArgs): Promise<AddAliasResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/add-alias`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ characterId, aliasName }),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Add alias failed (${res.status}).`);
  }
  return res.json();
}

async function mockAddAlias({ characterId, aliasName }: AddAliasArgs): Promise<AddAliasResponse> {
  await wait(60);
  const trimmed = aliasName.trim();
  if (!trimmed) {
    throw new Error('Alias name cannot be empty.');
  }
  /* Stateless — the cast-slice reducer dedupes on its own from the live
     store state. Returning alreadyPresent=false unconditionally is fine;
     the reducer no-ops when the alias is already there. */
  return { characterId, alias: trimmed, alreadyPresent: false };
}

async function realRepointAlias({
  bookId,
  sourceCharacterId,
  aliasName,
  targetCharacterId,
}: RepointAliasArgs): Promise<RepointAliasResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/repoint-alias`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceCharacterId, aliasName, targetCharacterId }),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Re-point alias failed (${res.status}).`);
  }
  return res.json();
}

async function mockRepointAlias({ aliasName }: RepointAliasArgs): Promise<RepointAliasResponse> {
  await wait(60);
  if (!aliasName.trim()) throw new Error('Alias name cannot be empty.');
  /* impactedChapters intentionally empty (same reason as mockUnlinkAlias); the
     ReassignLinesModal renders its empty state. */
  return { impactedChapters: [], alreadyPresent: false };
}

async function realGenerateVoiceStyle(
  bookId: string,
  characterId: string,
): Promise<GenerateVoiceStyleResponse> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/voice-style/generate`,
    { method: 'POST' },
  );
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Voice-style generation failed (${res.status}).`);
  }
  return res.json();
}

async function realGenerateAllVoiceStyles(bookId: string): Promise<GenerateAllVoiceStylesResponse> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/voice-style/generate-all`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Voice-style batch generation failed (${res.status}).`);
  }
  return res.json();
}

/* Mock voice-style generation — returns a canned persona so the future
   drawer can exercise the round-trip under VITE_USE_MOCKS without a live
   Gemini key. The persona is deterministic per characterId so a test can
   assert on it; the generate-all mock derives one for every non-narrator
   character in the live cast slice (the caller passes the ids it knows
   about, but the mock has no cast on its own, so it just echoes a single
   canned persona keyed by the requested characterId for the single route
   and an empty batch for generate-all — the redux store is authoritative). */
const MOCK_PERSONA = 'a warm, steady adult voice, mid-paced and grounded, quietly confident';

async function mockGenerateVoiceStyle(
  _bookId: string,
  _characterId: string,
): Promise<GenerateVoiceStyleResponse> {
  await wait(80);
  return { voiceStyle: MOCK_PERSONA };
}

async function realFetchDesignedPersona(
  bookId: string,
  characterId: string,
): Promise<FetchDesignedPersonaResponse> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/designed-persona`,
  );
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Designed-persona lookup failed (${res.status}).`);
  }
  return res.json();
}

/* Mock has no on-disk voice sidecars — return an empty persona so the drawer's
   lazy seed is a benign no-op under VITE_USE_MOCKS. */
async function mockFetchDesignedPersona(
  _bookId: string,
  _characterId: string,
): Promise<FetchDesignedPersonaResponse> {
  await wait(40);
  return { instruct: '' };
}

async function mockGenerateAllVoiceStyles(
  _bookId: string,
): Promise<GenerateAllVoiceStylesResponse> {
  await wait(120);
  /* Stateless mock — the cast lives in redux, not the mock. The drawer
     (Wave 4) dispatches setVoiceStyle per returned id; in mock mode the
     batch returns no entries and the UI can fall back to the single route
     per character. */
  return { voiceStyles: {}, failures: {} };
}

async function realOverrideLibraryCast(
  args: OverrideLibraryCastArgs,
): Promise<OverrideLibraryCastResponse> {
  const res = await fetch('/api/library-cast/override', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    let busyBookId: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string; bookId?: string };
      detail = body.error ?? '';
      code = body.code;
      busyBookId = body.bookId;
    } catch {
      /* not json */
    }
    /* #4564 — `code` tells a `book_busy` refusal (an analysis holds either book) from a failure;
       `bookId` names the book that refused. */
    throw Object.assign(new Error(detail || `Library override failed (${res.status}).`), {
      code,
      bookId: busyBookId,
    });
  }
  return res.json();
}

async function mockOverrideLibraryCast(
  args: OverrideLibraryCastArgs,
): Promise<OverrideLibraryCastResponse> {
  /* Mock mode has no workspace to write back to; the override is only
     meaningful against the real backend. Mirror mockMergeCharacters and
     return synthetic records on both sides so the UI can fire the call
     without crashing in the design-system environment. */
  await wait(60);
  const stub = (id: string): Character => ({ id, name: id, role: '', color: 'eliza' }) as Character;
  return {
    source: stub(args.sourceCharacterId),
    target: stub(args.targetCharacterId),
  };
}

async function realGetSeriesRoster(bookId: string): Promise<SeriesRosterResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/series-roster`);
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Series roster fetch failed (${res.status}).`);
  }
  return res.json();
}

async function mockGetSeriesRoster(bookId: string): Promise<SeriesRosterResponse> {
  await wait(40);
  void bookId;
  return { characters: MOCK_SERIES_ROSTER };
}

async function realGetSeriesCast(bookId: string): Promise<SeriesCastResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/series-cast`);
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Series cast fetch failed (${res.status}).`);
  }
  return res.json();
}

async function mockGetSeriesCast(bookId: string): Promise<SeriesCastResponse> {
  /* Mock mode has a single-book workspace with no series-mates on disk, so
     there is nothing to aggregate — the rebaseline modal degrades to its
     anchor cast (the open book), which is exactly the pre-aggregation
     behaviour the design-system environment expects. */
  await wait(40);
  void bookId;
  return { characters: [] };
}

async function realLinkPriorCharacter(
  args: LinkPriorCharacterArgs,
): Promise<LinkPriorCharacterResponse | LastVoiceAnswer> {
  const { bookId, ...body } = args;
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/link-prior`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = '';
    try {
      const refused = (await res.json()) as {
        error?: string;
        code?: string;
        books?: number;
        unreadable?: boolean;
      };
      const asks = lastVoiceAnswer(refused);
      if (asks) return asks;
      detail = refused.error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Manual continuity link failed (${res.status}).`);
  }
  return res.json();
}

/* POST /api/books/:bookId/cast/:characterId/not-linked-to  (plan 101) — the
   user has just declared "these two cross-book characters are intentionally
   different people" (e.g. teenage Wren vs adult Wren). Server pair-writes
   a symmetric record to both books' cast.json so the voices-view duplicate-
   candidate detection stops surfacing the pair. Mirror to redux via
   castActions.applyNotLinked. */
export interface NotLinkedToArgs {
  bookId: string;
  characterId: string;
  otherBookId: string;
  otherCharacterId: string;
}
export interface NotLinkedToResponse {
  pair: {
    a: { bookId: string; characterId: string };
    b: { bookId: string; characterId: string };
  };
}

async function realNotLinkedTo(args: NotLinkedToArgs): Promise<NotLinkedToResponse> {
  const { bookId, characterId, ...body } = args;
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/not-linked-to`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Mark-as-variant failed (${res.status}).`);
  }
  return res.json();
}

async function mockNotLinkedTo(args: NotLinkedToArgs): Promise<NotLinkedToResponse> {
  await wait(80);
  return {
    pair: {
      a: { bookId: args.bookId, characterId: args.characterId },
      b: { bookId: args.otherBookId, characterId: args.otherCharacterId },
    },
  };
}

/* DELETE /api/books/:bookId/cast/:characterId/not-linked-to  (fs-11) — undo a
   prior "different on purpose" decision. The server removes the symmetric
   `notLinkedTo` pair from BOTH books' cast.json so the voices-view duplicate
   detector re-surfaces the pair. Mirror to redux via
   castActions.removeNotLinked + the foreign-cast cache counterpart. */
async function realRemoveNotLinkedTo(args: NotLinkedToArgs): Promise<NotLinkedToResponse> {
  const { bookId, characterId, ...body } = args;
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/not-linked-to`,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Unmark-variant failed (${res.status}).`);
  }
  return res.json();
}

async function mockRemoveNotLinkedTo(args: NotLinkedToArgs): Promise<NotLinkedToResponse> {
  await wait(80);
  return {
    pair: {
      a: { bookId: args.bookId, characterId: args.characterId },
      b: { bookId: args.otherBookId, characterId: args.otherCharacterId },
    },
  };
}

/* POST /api/books/:bookId/cast/:characterId/decline-voice-link  (#3992) — the
   match drawer's "Don't reuse". Redux's declineMatch clears `matchedFrom`, but
   the row keeps the earlier book's voiceUuid and nothing on disk says it was
   declined, so a re-analysis re-links it and a redesign overwrites the earlier
   book's voice. This records `declinedVoiceFrom` server-side (the cast PUT cannot:
   it takes the field from disk), clears `matchedFrom` and moves the row onto a
   voice no other book holds, in one locked step; `voiceUuid` is the row's uuid
   after it. The caller applies the reducer only after it succeeds. Idempotent. */
export interface DeclineVoiceLinkArgs {
  bookId: string;
  characterId: string;
  fromBookId: string;
}
export interface DeclineVoiceLinkResponse {
  declinedVoiceFrom: string[];
  declinedVoiceUuids: string[];
  voiceUuid: string | null;
  /** True when the row was moved onto a voice of its own (a fork); false when it already owned its voice. */
  separated: boolean;
  /** Other rows of the same book that moved onto `voiceUuid` with it. */
  movedCharacterIds: string[];
  /** #6259 — the voices of the book's rows after the step. */
  castVoices?: CastVoice[];
}

const DECLINE_UNREACHABLE = 'Check the server is running, then try again.';

async function realDeclineVoiceLink(args: DeclineVoiceLinkArgs): Promise<DeclineVoiceLinkResponse> {
  const { bookId, characterId, fromBookId } = args;
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/decline-voice-link`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromBookId }),
    },
  ).catch(() => {
    /* server unreachable: fetch's own text ("Failed to fetch") is not a sentence */
    throw new Error(DECLINE_UNREACHABLE);
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || DECLINE_UNREACHABLE);
  }
  return res.json();
}

async function mockDeclineVoiceLink(args: DeclineVoiceLinkArgs): Promise<DeclineVoiceLinkResponse> {
  await wait(80);
  return { declinedVoiceFrom: [args.fromBookId], declinedVoiceUuids: [], voiceUuid: null, separated: false, movedCharacterIds: [] };
}

/* #6243 — give a character its own copy of another character's designed voice.
   `code` carries the server's refusal (`voice_exists`, `book_busy`, ...). */
export interface CopyVoiceArgs {
  bookId: string;
  characterId: string;
  sourceBookId: string;
  sourceCharacterId: string;
  replace?: boolean;
}
export interface CopyVoiceResponse {
  copied: boolean;
  character: Character;
  followers?: ApiComponents['schemas']['VoiceFollowers'];
}

async function realCopyVoice(args: CopyVoiceArgs): Promise<CopyVoiceResponse> {
  const { bookId, characterId, sourceBookId, sourceCharacterId, replace } = args;
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/copy-voice`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceBookId, sourceCharacterId, replace }),
    },
  ).catch(() => {
    throw new Error(DECLINE_UNREACHABLE);
  });
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    let lastVoice: LastVoice | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string; lastVoice?: LastVoice };
      detail = body.error ?? '';
      code = body.code;
      lastVoice = body.lastVoice;
    } catch {
      /* not json */
    }
    throw Object.assign(new Error(detail || DECLINE_UNREACHABLE), { code, lastVoice });
  }
  return res.json();
}

/* The mock's `lastUse` (plan 317 part 5): does giving `leaving` another voice leave a designed
   one with no character on it? */
function mockLastVoice(leaving: { bookId: string; characterId: string }[]): LastVoice | undefined {
  const gone = new Set(leaving.map((r) => `${r.bookId}|${r.characterId}`));
  const left = new Set<string>();
  const used = new Set<string>();
  for (const [bookId, state] of MOCK_BOOK_STATES) {
    for (const row of state.cast?.characters ?? []) {
      const slot = row.overrideTtsVoices?.qwen;
      if (!slot?.name) continue;
      if (!gone.has(`${bookId}|${row.id}`)) used.add(slot.name);
      else if (!slot.libraryUuid && slot.provenance !== 'cloned') left.add(slot.name);
    }
  }
  if (![...left].some((name) => !used.has(name))) return undefined;
  return { books: new Set(leaving.map((r) => r.bookId)).size };
}

async function mockCopyVoice(args: CopyVoiceArgs): Promise<CopyVoiceResponse> {
  await wait(80);
  const prev = MOCK_BOOK_STATES.get(args.bookId);
  const target = prev?.cast?.characters.find((c) => c.id === args.characterId);
  if (!prev?.cast || !target) throw new Error('That character is no longer in this book.');
  const lastVoice = args.replace ? undefined : mockLastVoice([args]);
  if (target.overrideTtsVoices?.qwen?.name && !args.replace) {
    throw Object.assign(new Error('This character already has a designed voice.'), {
      code: 'voice_exists',
      lastVoice,
    });
  }
  const voiceUuid = makeSecureUuid();
  const character: Character = {
    ...target,
    voiceUuid,
    ttsEngine: 'qwen',
    voiceState: 'tuned',
    overrideTtsVoices: { ...target.overrideTtsVoices, qwen: { name: `qwen-${voiceUuid}` } },
  };
  delete character.voiceId;
  delete character.matchedFrom;
  MOCK_BOOK_STATES.set(args.bookId, {
    ...prev,
    cast: {
      ...prev.cast,
      characters: prev.cast.characters.map((c) => (c.id === character.id ? character : c)),
    },
  });
  return { copied: true, character };
}

/* POST /api/books/:bookId/cast/:characterId/reject-orphan-match  (#2040 Task
   17) — the orphaned-character-fallback banner's "not the same character"
   action. `characterId` is the LIVE character the orphaned id resolved onto
   (or the candidate the user picked, for an unresolved row); `orphanedId` is
   the map key. Mirror to redux via BOTH castActions.applyOrphanRejection
   (flips the orphan-map entry to unresolved) and castActions.applyNotLinked
   (the notLinkedTo edge onto the live character — same reducer the
   cross-book "different variant" flow uses, since the matcher it feeds
   ignores bookId, so a same-book edge binds correctly). */
export interface RejectOrphanMatchArgs {
  bookId: string;
  characterId: string;
  orphanedId: string;
}
/** How `orphanedId` resolves against the live cast + id history, mirrors the
    server's `ResolutionTier` (server/src/routes/cast-reject-orphan.ts) — kept
    as a local literal union rather than importing the server type. `null`
    when it doesn't resolve at all. */
export type RejectOrphanResolutionTier =
  | 'exact'
  | 'history'
  | 'normalised-id'
  | 'normalised-history'
  | null;
export interface RejectOrphanMatchResponse {
  characterId: string;
  orphanedId: string;
  alreadyPresent: boolean;
  resolution: RejectOrphanResolutionTier;
  resolvedCharacterId?: string;
}

async function realRejectOrphanMatch(
  args: RejectOrphanMatchArgs,
): Promise<RejectOrphanMatchResponse> {
  const { bookId, characterId, orphanedId } = args;
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/reject-orphan-match`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orphanedId }),
    },
  );
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      detail = body.error ?? '';
      code = body.code;
    } catch {
      /* not json */
    }
    /* R57 — `code` tells a `book_busy` refusal (an analysis holds the book) from a failure. */
    throw Object.assign(new Error(detail || `Reject match failed (${res.status}).`), { code });
  }
  return res.json();
}

/* #2092/#2089 M5 (review round 1) — module-level mock state tracking which
   (bookId, characterId, orphanedId) pairs this mock session has actually
   rejected, so `mockUndoRejectOrphanMatch` can be honest about
   `wasRejected` instead of unconditionally claiming success for a pair
   that was never rejected (or already undone) — mirroring the real route,
   which returns `wasRejected: false` for an absent pair. Without this, the
   e2e Undo assertion at e2e/orphaned-character-fallback-banner.spec.ts
   could not fail for any server-side reason: the mock always said "yes,
   undone" regardless of what actually preceded the click. Same
   module-level-mutable-state pattern as `mockTourCompletedAt`/
   `mockMergeSuggestions` elsewhere in this file. */
const mockRejectedOrphanPairs = new Set<string>();
function rejectedOrphanPairKey(args: RejectOrphanMatchArgs): string {
  return JSON.stringify([args.bookId, args.characterId, args.orphanedId]);
}

/** Review round 2 "Also fix" — `mockRejectedOrphanPairs` is module-level and
    was never resettable, so two tests in one file (or one test calling
    reject/undo more than once with the same tuple) would see cross-test
    leakage. Same `_resetMock*` convention as `_resetMockListenStats`/
    `_resetMockAppInfo`/`_resetMockScriptReviewInFlight` elsewhere in this
    file — call from a test's `beforeEach`. */
export function _resetMockRejectedOrphanPairs(): void {
  mockRejectedOrphanPairs.clear();
}

export async function mockRejectOrphanMatch(
  args: RejectOrphanMatchArgs,
): Promise<RejectOrphanMatchResponse> {
  await wait(80);
  mockRejectedOrphanPairs.add(rejectedOrphanPairKey(args));
  /* D2 — a reject always leaves `orphanedId` unresolved (null) in the mock:
     the pair-scoped block the (fake) write just recorded applies, and mock
     mode has no real resolver to consult for some other, unblocked tier. */
  return {
    characterId: args.characterId,
    orphanedId: args.orphanedId,
    alreadyPresent: false,
    resolution: null,
    resolvedCharacterId: undefined,
  };
}

/* DELETE /api/books/:bookId/cast/:characterId/reject-orphan-match (#2092/
   #2089 D5) — undo a prior reject. Same path + body shape as the POST
   (`RejectOrphanMatchArgs`) deliberately. */
export interface UndoRejectOrphanMatchResponse {
  characterId: string;
  orphanedId: string;
  wasRejected: boolean;
  resolution: RejectOrphanResolutionTier;
  resolvedCharacterId?: string;
  /** Review round 3 (I-B/M-6) — the raw `from` id(s) of every rejectedPairs
      entry this DELETE actually removed; always present (empty when
      `wasRejected` is false). A governing pair's `from` need not equal
      `orphanedId` itself, so this — not `orphanedId` — is what the caller
      must key its `notLinkedTo` redux mirror off (see cast.tsx's
      `handleUndoOrphanRejection`). */
  removedFrom: string[];
  /** C1 (fix round 1) — set (non-empty) when one or more removed pairs
      skipped restoring their forgotten `supersededBy` alias because a newer
      one already exists; see the server route's own doc comment. Round 3
      (M-7) widened from a single string to an array, since more than one
      removed pair can each skip independently. The mock never sets this
      (it has no `supersededBy` state to conflict with). */
  supersededByOther?: string[];
  /** #2161 — the sibling refusal case: set (non-empty) when one or more
      removed pairs had a forgotten `supersededBy` alias to restore, but the
      restore was REFUSED because that alias's own target has quietly
      stopped being a live cast id since the original reject (see the
      server route's own doc comment). Each entry is the dead target id.
      `mockUndoRejectOrphanMatch` sets this for the
      `MOCK_TARGET_NOT_LIVE_ORPHANED_ID` sentinel orphaned id, for e2e
      coverage — see its own comment. */
  targetNotLive?: string[];
}

/** #2161 — e2e sentinel: `mockUndoRejectOrphanMatch` reports this exact id
    as the dead target of a refused alias restore whenever the row being
    undone is THIS orphaned id, giving `test:e2e` a deterministic way to
    drive the "the toast must not claim success" path without a real
    `cast-id-history.json` on disk (mock mode has none). Not a real
    character id — chosen to read unambiguously as a fixture in a toast. */
export const MOCK_TARGET_NOT_LIVE_ORPHANED_ID = 'orphan-with-dead-alias-target';

async function realUndoRejectOrphanMatch(
  args: RejectOrphanMatchArgs,
): Promise<UndoRejectOrphanMatchResponse> {
  const { bookId, characterId, orphanedId } = args;
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/reject-orphan-match`,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orphanedId }),
    },
  );
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      detail = body.error ?? '';
      code = body.code;
    } catch {
      /* not json */
    }
    /* R57 — `code` tells a `book_busy` refusal (an analysis holds the book) from a failure. */
    throw Object.assign(new Error(detail || `Undo reject match failed (${res.status}).`), { code });
  }
  return res.json();
}

export async function mockUndoRejectOrphanMatch(
  args: RejectOrphanMatchArgs,
): Promise<UndoRejectOrphanMatchResponse> {
  await wait(80);
  const key = rejectedOrphanPairKey(args);
  if (!mockRejectedOrphanPairs.has(key)) {
    /* M5 — honest genuine-miss/never-rejected case: mirrors the real
       route's `wasRejected: false` for a pair that was never rejected (or
       already undone once). */
    return {
      characterId: args.characterId,
      orphanedId: args.orphanedId,
      wasRejected: false,
      resolution: null,
      resolvedCharacterId: undefined,
      removedFrom: [],
    };
  }
  mockRejectedOrphanPairs.delete(key);
  /* #2161 — the `MOCK_TARGET_NOT_LIVE_ORPHANED_ID` sentinel simulates the
     server refusing to restore a forgotten alias because its own target
     has quietly stopped being live, so `test:e2e` (mock mode, no real
     cast-id-history.json to seed) can still drive the "the toast must not
     claim success" path deterministically. Every other orphanedId keeps
     the ordinary canned-success shape below. */
  if (args.orphanedId === MOCK_TARGET_NOT_LIVE_ORPHANED_ID) {
    return {
      characterId: args.characterId,
      orphanedId: args.orphanedId,
      wasRejected: true,
      resolution: null,
      resolvedCharacterId: undefined,
      removedFrom: [args.orphanedId],
      targetNotLive: ['ghost-alias-target'],
    };
  }
  /* Mock mode has no real resolver either, so it assumes the common/lossless
     case: undo restores resolution onto the same `characterId` the reject
     had blocked (a 'history' match — collapses to 'alias' in the frontend's
     own banner taxonomy, same as the real server's typical case).
     `removedFrom` is always `[args.orphanedId]` here — mock mode never
     simulates a governing pair recorded under a DIFFERENT raw spelling than
     the row's own id, so the row's own id is always what was "removed". */
  return {
    characterId: args.characterId,
    orphanedId: args.orphanedId,
    wasRejected: true,
    resolution: 'history',
    resolvedCharacterId: args.characterId,
    removedFrom: [args.orphanedId],
  };
}

/* POST /api/books/:bookId/cast/:characterId/link-orphan-match  (#2238) — the
   orphaned-character-fallback banner's "Link to this character" action, the
   positive mirror of `rejectOrphanMatch` above. `characterId` is the live
   cast member the user picked from the needs-decision row's own <select>
   (the same candidate state the reject button reads); `orphanedId` is the
   map key. Mirrored to redux via castActions.applyOrphanLink alone — unlike
   a reject, a link never writes a notLinkedTo edge, so there is no second
   dispatch to pair it with. When the row already carries this candidate in
   `rejectedAgainst` (a prior "not the same character" for this exact pair),
   the caller (`handleLinkOrphanMatch`, src/views/cast.tsx) reuses the
   EXISTING undo path (`handleUndoOrphanRejection`) to clear it BEFORE
   calling this — see the server route's own doc comment
   (server/src/routes/cast-link-orphan.ts) for why a second removal
   implementation does not belong here. */
export interface LinkOrphanMatchArgs {
  bookId: string;
  characterId: string;
  orphanedId: string;
}
export interface LinkOrphanMatchResponse {
  characterId: string;
  orphanedId: string;
  resolution: RejectOrphanResolutionTier;
  resolvedCharacterId?: string;
}

async function realLinkOrphanMatch(args: LinkOrphanMatchArgs): Promise<LinkOrphanMatchResponse> {
  const { bookId, characterId, orphanedId } = args;
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(characterId)}/link-orphan-match`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orphanedId }),
    },
  );
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      detail = body.error ?? '';
      code = body.code;
    } catch {
      /* not json */
    }
    /* R57 — `code` tells a `book_busy` refusal (an analysis holds the book) from a failure. */
    throw Object.assign(new Error(detail || `Link match failed (${res.status}).`), { code });
  }
  return res.json();
}

export async function mockLinkOrphanMatch(args: LinkOrphanMatchArgs): Promise<LinkOrphanMatchResponse> {
  await wait(80);
  /* Linking a pair clears any mock-tracked rejection for it too — mirrors
     the real server durably clearing the rejection (via the frontend's
     reused undo call) before this write is ever reached in the normal
     flow. */
  mockRejectedOrphanPairs.delete(rejectedOrphanPairKey(args));
  return {
    characterId: args.characterId,
    orphanedId: args.orphanedId,
    resolution: 'history',
    resolvedCharacterId: args.characterId,
  };
}

async function realAddFromSeriesRoster(
  args: AddFromSeriesRosterArgs,
): Promise<AddFromSeriesRosterResponse> {
  const { bookId, ...body } = args;
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/add-from-roster`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      detail = body.error ?? '';
      code = body.code;
    } catch {
      /* not json */
    }
    /* R57 — `code` tells a `book_busy` refusal (an analysis holds the book) from a failure. */
    throw Object.assign(new Error(detail || `Add-from-roster failed (${res.status}).`), { code });
  }
  return res.json();
}

async function mockAddFromSeriesRoster(
  args: AddFromSeriesRosterArgs,
): Promise<AddFromSeriesRosterResponse> {
  await wait(120);
  const prior = MOCK_SERIES_ROSTER.find(
    (e) => e.bookId === args.targetBookId && e.id === args.targetCharacterId,
  );
  if (!prior) {
    throw new Error(`Target character "${args.targetCharacterId}" not found in mock roster.`);
  }
  /* Mock id mirrors the server's slug pattern so e2e specs reading the
     id from a fixture stay aligned across mock + real. */
  const newId = `${prior.id}_from_${args.targetBookId.slice(0, 8)}`;
  return {
    character: {
      id: newId,
      name: prior.name,
      role: 'character',
      color: 'unset',
      gender: prior.gender,
      ageRange: prior.ageRange,
      voiceId: prior.voiceId,
      voiceState: 'reused',
      matchedFrom: {
        bookId: args.targetBookId,
        characterId: args.targetCharacterId,
        bookTitle: prior.bookTitle,
        confidence: 1,
        byHand: true,
      },
    } as import('./types').Character,
  };
}

async function realCreateCharacter(
  bookId: string,
  fields: CreateCharacterFields,
): Promise<CreateCharacterResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      detail = body.error ?? '';
      code = body.code;
    } catch {
      /* not json */
    }
    /* R57 — `code` tells a `book_busy` refusal (an analysis holds the book) from a failure. */
    throw Object.assign(new Error(detail || `Create character failed (${res.status}).`), { code });
  }
  return res.json();
}

export async function mockCreateCharacter(
  _bookId: string,
  fields: CreateCharacterFields,
): Promise<CreateCharacterResponse> {
  await wait(120);
  const slug =
    fields.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '') || 'character';
  return {
    character: {
      id: slug,
      name: fields.name.trim(),
      role: fields.role ?? 'character',
      color: 'unset',
      gender: fields.gender,
      ageRange: fields.ageRange,
      voiceState: 'generated',
    } as import('./types').Character,
  };
}

export async function mockLinkPriorCharacter(
  args: LinkPriorCharacterArgs,
): Promise<LinkPriorCharacterResponse | LastVoiceAnswer> {
  /* Echo the canonical prior-roster entry so the drawer can dispatch a
     valid applyManualMatch and the "Continuity preserved" footer surfaces
     in the design environment. Like the real route, a locked source is not
     linked and echoes its OWN voiceId; any other row takes the target's voice,
     which the mock book keeps over a reload. */
  await wait(120);
  const prior = MOCK_SERIES_ROSTER.find(
    (e) => e.bookId === args.targetBookId && e.id === args.targetCharacterId,
  );
  const book = MOCK_BOOK_STATES.get(args.bookId);
  const source = book?.cast?.characters.find((c) => c.id === args.sourceCharacterId);
  const locked = source?.voiceState === 'locked';
  /* #6391 -- a link that takes a last voice asks first. A locked row keeps its voice. */
  if (source && !locked && !args.confirmLastVoice) {
    const lastVoice = mockLastVoice([
      { bookId: args.bookId, characterId: args.sourceCharacterId },
    ]);
    if (lastVoice) return { lastVoice };
  }
  /* Solway Bay is seeded with no cast: a link to one of its voiced characters brings that row. */
  const lender = MOCK_BOOK_STATES.get(args.targetBookId);
  const rosterVoice = MOCK_ROSTER_VOICES[args.targetCharacterId];
  if (prior && rosterVoice && lender && !lender.cast) {
    const row: Character = {
      id: prior.id,
      name: prior.name,
      role: 'Captain',
      color: 'halloran',
      voiceId: prior.voiceId,
      ...rosterVoice,
    };
    MOCK_BOOK_STATES.set(args.targetBookId, { ...lender, cast: { characters: [row] } });
  }
  const matchedFrom = {
    bookId: args.targetBookId,
    characterId: args.targetCharacterId,
    bookTitle: prior?.bookTitle ?? 'Solway Bay',
    confidence: 1,
    ...(locked ? {} : { byHand: true }),
  };
  const target = MOCK_BOOK_STATES.get(args.targetBookId)?.cast?.characters.find(
    (c) => c.id === args.targetCharacterId,
  );
  const voiceId = locked ? source?.voiceId : (target?.voiceId ?? prior?.voiceId);
  if (!book?.cast || !source) return { matchedFrom, voiceId };
  const linked: Character = locked
    ? source
    : {
        ...source,
        matchedFrom,
        voiceId,
        voiceState: 'reused',
        ...(target
          ? {
              ttsEngine: target.ttsEngine,
              overrideTtsVoices: target.overrideTtsVoices,
              voiceUuid: target.voiceUuid,
              voiceStyle: target.voiceStyle,
            }
          : {}),
      };
  const characters = book.cast.characters.map((c) => (c === source ? linked : c));
  MOCK_KEPT_CASTS.add(args.bookId);
  MOCK_BOOK_STATES.set(args.bookId, { ...book, cast: { ...book.cast, characters } });
  const lent = MOCK_BOOK_STATES.get(args.targetBookId);
  if (lent?.cast) {
    MOCK_KEPT_CASTS.add(args.targetBookId);
    MOCK_BOOK_STATES.set(args.targetBookId, lent);
  }
  return { matchedFrom, voiceId, castVoices: characters };
}

/* The ready-made voice a roster character plays, for the ones that have one. */
const MOCK_ROSTER_VOICES: Record<string, Pick<Character, 'ttsEngine' | 'overrideTtsVoices'>> = {
  'old-halloran': { ttsEngine: 'coqui', overrideTtsVoices: { coqui: { name: 'Damien Black' } } },
};

/* Canned prior-series roster for The Northern Star. Two characters from
   the (mocked) first book "Solway Bay" that don't appear in the current
   book — gives mock mode something to surface in the "From prior books
   in Northern Coast Trilogy" optgroup. The user picks one to exercise
   the link-prior flow without a real backend on disk. */
const MOCK_SERIES_ROSTER: SeriesRosterEntry[] = [
  {
    id: 'old-halloran',
    name: 'Captain James Halloran',
    bookId: 'sb',
    bookTitle: 'Solway Bay',
    voiceId: 'v_halloran_solway',
    aliases: ['the old captain'],
    gender: 'male',
    ageRange: 'elderly',
  },
  {
    id: 'mae-vance',
    name: 'Mae Vance',
    bookId: 'sb',
    bookTitle: 'Solway Bay',
    voiceId: 'v_mae_vance',
    gender: 'female',
    ageRange: 'adult',
  },
];

export interface ReparseBookResponse {
  state: { chapters: Array<{ id: number; title: string; slug: string }> };
  chapterCount: number;
  chapterTitles: string[];
  /** Rich chapter records used by the re-parse confirmation dialog so it
      can render include/exclude checkboxes with the auto-suggest heuristic
      against the freshly-parsed chapter list. Optional because pre-feature
      server builds omitted it; the dialog falls back to chapterTitles
      when this is missing. */
  chapters?: Array<{
    id: number;
    title: string;
    slug: string;
    wordCount: number;
    excluded: boolean;
  }>;
}
/* `idFromFolder=0` on a re-parse and a replace: the library offers them only on a row whose
   id is its own, and without it the server refuses when a damaged row has the same id (#7017). */
async function realReparseBook(bookId: string): Promise<ReparseBookResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/reparse?idFromFolder=0`, {
    method: 'POST',
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Re-parse failed (${res.status}).`);
  }
  return res.json();
}

async function realReplaceManuscript(bookId: string, file: File): Promise<ReparseBookResponse> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/replace-manuscript?idFromFolder=0`, {
    method: 'POST',
    body: form,
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Replace manuscript failed (${res.status}).`);
  }
  return res.json();
}

/** `idFromFolder` is the library row's own value: two rows can share a `bookId`,
 *  and the server deletes only the kind named here (#7017). A row that does not
 *  carry it sends nothing, and the server refuses if two books answer to the id. */
async function realDeleteBook(bookId: string, idFromFolder?: boolean, folder?: string): Promise<void> {
  let which = idFromFolder === undefined ? '' : `?idFromFolder=${idFromFolder ? '1' : '0'}`;
  if (idFromFolder && folder !== undefined) which += `&folder=${encodeURIComponent(folder)}`;
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}${which}`, { method: 'DELETE' });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Delete failed (${res.status}).`);
  }
}

async function mockDeleteBook(_bookId: string, _idFromFolder?: boolean, _folder?: string): Promise<void> {
  await wait(80);
}

async function realLoadSample(slug: string): Promise<{ bookId: string }> {
  const res = await fetch(`/api/samples/${encodeURIComponent(slug)}/load`, { method: 'POST' });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Couldn't load the sample (${res.status}).`);
  }
  return res.json();
}
export async function mockLoadSample(_slug: string): Promise<{ bookId: string }> {
  await wait(150);
  /* Idempotent: skip seeding if already registered. */
  if (!mockSampleLibraryEntry) {
    /* Derive the sample's BookStateResponse from the marketing fixture.
       The fixture uses bookId 'coalfall-commission'; we re-key it to the
       canonical sample id that the real /api/samples/:slug/load would return.
       completedSlugs is narrowed to only the first real story chapter
       (id 3, slug '03-the-knock'; ids 1–2 are excluded title/credit pages)
       so the guided tour opens to Generate with "Resume generation" and the
       Listen view shows ch 1 playable + the rest pending. */
    const base = HOLLOW_TIDE_BOOK_STATES.get('coalfall-commission');
    const now = new Date().toISOString();
    const bookState: BookStateResponse = base
      ? {
          ...base,
          state: { ...base.state, bookId: SAMPLE_BOOK_ID, updatedAt: now },
          /* Defensive shallow clone: cast.characters and manuscriptEdits.sentences
             carry arrays that callers (e.g. mockPutBookState) may mutate in-place.
             Without this the spread above shares those arrays by reference with the
             module-level marketing fixture, so a write to the sample's cast would
             corrupt HOLLOW_TIDE_BOOK_STATES across subsequent test runs. */
          cast: base.cast ? { ...base.cast, characters: [...base.cast.characters] } : base.cast,
          manuscriptEdits: base.manuscriptEdits?.sentences
            ? { ...base.manuscriptEdits, sentences: [...base.manuscriptEdits.sentences] }
            : base.manuscriptEdits,
          completedSlugs: ['03-the-knock'],
        }
      : {
          /* Fallback if the marketing fixture is ever restructured: minimal
             navigable state so the tour doesn't crash. */
          state: {
            bookId: SAMPLE_BOOK_ID,
            manuscriptId: 'mns_coalfall',
            title: 'The Coalfall Commission',
            author: 'Castwright',
            series: 'Standalones',
            seriesPosition: null,
            isStandalone: true,
            manuscriptFile: 'manuscript.epub',
            castConfirmed: true,
            chapters: [
              { id: 1, title: 'The Coalfall Commission', slug: '01-title', excluded: true },
              { id: 2, title: 'The Coalfall Commission', slug: '02-credit', excluded: true },
              { id: 3, title: 'Chapter One — The Knock', slug: '03-the-knock', duration: '41:12' },
              { id: 4, title: 'Chapter Two — The Pour', slug: '04-the-pour', duration: '38:44' },
            ],
            coverGradient: ['#3C194F', '#0F0E0D'],
            createdAt: now,
            updatedAt: now,
            narratorCredit: null,
          },
          cast: null,
          manuscript: { wordCount: 84_000, format: 'epub' },
          manuscriptEdits: null,
          revisions: null,
          completedSlugs: ['03-the-knock'],
          changeLog: null,
        };

    mockSampleLibraryEntry = {
      bookId: SAMPLE_BOOK_ID,
      title: 'The Coalfall Commission',
      author: 'Castwright',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      status: 'generating',
      chapterCount: 4,
      completedChapters: 1,
      characterCount: bookState.cast?.characters.length ?? 12,
      voiceCount: bookState.cast?.characters.length ?? 12,
      progress: 0.25,
      runtime: '2h 41m',
      lastWorkedOn: 'Just now',
      coverGradient: ['#3C194F', '#0F0E0D'],
      tags: [],
      /* Derived from the sample's book state the way scan.ts does, so the card
         shows the English badge rather than "Language unset" (#5315). */
      language: bookState.state.language ?? 'en',
      languageSet: Boolean(bookState.state.language?.trim()),
    };
    MOCK_BOOK_STATES.set(SAMPLE_BOOK_ID, bookState);
  }
  return { bookId: SAMPLE_BOOK_ID };
}

/* Plan 289 — the server rotates the book's edit epoch in re-parse / replace
   (and Start fresh); the mock does the same so a stale base is refused after. */
function rotateMockEditEpoch(bookId: string): void {
  MOCK_EDIT_EPOCHS.set(bookId, (MOCK_EDIT_EPOCHS.get(bookId) ?? 0) + 1);
}

export async function mockReparseBook(bookId: string): Promise<ReparseBookResponse> {
  await wait(120);
  rotateMockEditEpoch(bookId);
  return { state: { chapters: [] }, chapterCount: 0, chapterTitles: [], chapters: [] };
}

export async function mockReplaceManuscript(bookId: string, _file: File): Promise<ReparseBookResponse> {
  await wait(120);
  rotateMockEditEpoch(bookId);
  return { state: { chapters: [] }, chapterCount: 0, chapterTitles: [], chapters: [] };
}

/* Per-chapter exclude toggle. Used by the Generate view's chapter row to
   opt a chapter out of (or back into) analysis + audio. The server flips
   the flag in state.json, propagates to the in-memory ManuscriptRecord,
   and cleans up stale audio when newly excluded. */
export interface SetChapterExcludedResponse {
  id: number;
  title: string;
  slug: string;
  excluded: boolean;
}
async function realSetChapterExcluded(
  bookId: string,
  chapterId: number,
  excluded: boolean,
): Promise<SetChapterExcludedResponse> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/chapters/${chapterId}/exclude`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ excluded }),
    },
  );
  if (!res.ok) {
    let detail = '';
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      detail = body.error ?? '';
      code = body.code;
    } catch {
      /* not json */
    }
    /* #3774 — `code` lets a caller tell a `book_busy` refusal (a job holds the
       book; retry once it settles) from any other failure. */
    throw Object.assign(new Error(detail || `Exclude toggle failed (${res.status}).`), { code });
  }
  return res.json();
}

async function mockSetChapterExcluded(
  _bookId: string,
  chapterId: number,
  excluded: boolean,
): Promise<SetChapterExcludedResponse> {
  await wait(60);
  return {
    id: chapterId,
    title: `Chapter ${chapterId}`,
    slug: `${String(chapterId).padStart(2, '0')}-mock`,
    excluded,
  };
}

/* "Not queued" hold toggle — set when the user deletes an un-rendered
   chapter's entry from the generation queue, cleared when they re-queue it.
   Mirrors setChapterExcluded but hits the held endpoint (no audio cleanup
   server-side). See server/src/routes/book-state.ts held handler. */
export interface SetChapterHeldResponse {
  id: number;
  title: string;
  slug: string;
  held: boolean;
}
async function realSetChapterHeld(
  bookId: string,
  chapterId: number,
  held: boolean,
): Promise<SetChapterHeldResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/chapters/${chapterId}/held`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ held }),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Held toggle failed (${res.status}).`);
  }
  return res.json();
}

async function mockSetChapterHeld(
  bookId: string,
  chapterId: number,
  held: boolean,
): Promise<SetChapterHeldResponse> {
  await wait(60);
  /* Persist into the mock book-state like the real server does, so a later
     getBookState re-hydrate keeps the hold (a no-op mock would let the next
     hydrate clobber the optimistic slice flag). */
  const prev = MOCK_BOOK_STATES.get(bookId);
  const ch = prev?.state.chapters.find((c) => c.id === chapterId);
  if (prev && ch) {
    ch.held = held ? true : undefined;
  }
  return {
    id: chapterId,
    title: ch?.title ?? `Chapter ${chapterId}`,
    slug: ch?.slug ?? `${String(chapterId).padStart(2, '0')}-mock`,
    held,
  };
}

/* Plan 78 — user-supplied chapter rename. Server updates state.json
   atomically (trimming whitespace, rejecting empty / >200-char), flips
   `titleOverridden` to true so subsequent heuristic refresh-titles
   passes leave it alone, and renames the on-disk audio file if any
   exists. Sentence ids and analysis cache are untouched — pure label
   mutation. */
export interface RenameChapterResponse {
  id: number;
  title: string;
  slug: string;
  titleOverridden: boolean;
}
async function realRenameChapter(
  bookId: string,
  chapterId: number,
  title: string,
): Promise<RenameChapterResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/chapters/${chapterId}/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) {
    let detail = '';
    let code: unknown;
    let refusedChapterId: unknown;
    try {
      ({ error: detail = '', code, chapterId: refusedChapterId } = (await res.json()) as {
        error?: string;
        code?: unknown;
        chapterId?: unknown;
      });
    } catch {
      /* not json */
    }
    /* #5145 - the mismatch refusal keeps its message but carries the chapter to re-analyse (as postRestructure). */
    if (res.status === 409 && code === 'chapter_analysis_mismatch' && detail) {
      const refusal = new AnalysisError(detail, code);
      if (typeof refusedChapterId === 'number') refusal.chapterId = refusedChapterId;
      throw refusal;
    }
    throw new Error(detail || `Chapter rename failed (${res.status}).`);
  }
  return res.json();
}

async function mockRenameChapter(
  _bookId: string,
  chapterId: number,
  title: string,
): Promise<RenameChapterResponse> {
  await wait(60);
  const trimmed = title.trim();
  if (trimmed.length === 0) throw new Error('Title must not be empty.');
  if (trimmed.length > 200) throw new Error('Title must be 200 characters or fewer.');
  return {
    id: chapterId,
    title: trimmed,
    slug: `${String(chapterId).padStart(2, '0')}-mock`,
    titleOverridden: true,
  };
}

/* Chapter restructure — merge/split/reorder (plan 51).
   Pure-remap semantics: sentences keep their text + characterId +
   voice assignment; only chapterId pointers and per-chapter sentence
   ids are rewritten. Audio for content-changed chapters is deleted on
   disk (chapter unplayable until regen); audio for renumbered-only
   chapters is renamed in place. See docs/features/archive/51-restructure-chapters.md. */
export interface ChapterRestructureResponse {
  chapters: Array<{
    id: number;
    title: string;
    slug: string;
    duration?: string;
    excluded?: boolean;
    audioModelKey?: string;
    audioRenderedAt?: string;
  }>;
  sentenceRemap: Array<{
    oldChapterId: number;
    oldSentenceId: number;
    newChapterId: number;
    newSentenceId: number;
  }>;
  /** #4227 — the manuscript slice token of the edits the route read (after
      replaying an interrupted restructure's journal, before its own rewrite).
      When it differs from the token the client last learned, the edits moved
      under the client and `sentenceRemap` must not be applied to its copy.
      Absent from the mock, which has no disk. */
  editsRevisionBefore?: Record<string, string>;
  /** Non-fatal advisories from the post-process passes (plan 70a):
      orphan recovery counts, empty-chapter prune counts, generic-title
      renumber counts. Empty / absent when the operation was clean.
      Consumed by the Restructure view to surface a toast. */
  warnings?: string[];
}

async function postRestructure(
  bookId: string,
  endpoint: 'merge' | 'split' | 'reorder' | 'exclude' | 'refresh-titles',
  body: unknown,
): Promise<ChapterRestructureResponse> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/chapters/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = '';
    let code: unknown;
    let chapterId: unknown;
    try {
      ({ error: detail = '', code, chapterId } = (await res.json()) as { error?: string; code?: unknown; chapterId?: unknown });
    } catch {
      /* not json */
    }
    /* #5145 - the mismatch refusal keeps its message but carries the chapter to re-analyse. */
    if (res.status === 409 && code === 'chapter_analysis_mismatch' && detail) {
      const refusal = new AnalysisError(detail, code);
      if (typeof chapterId === 'number') refusal.chapterId = chapterId;
      throw refusal;
    }
    /* #7044 - the code says whether the refusal can have changed anything. */
    throw Object.assign(new Error(detail || `Chapter ${endpoint} failed (${res.status}).`), { code });
  }
  return res.json();
}

async function realMergeChapters(
  bookId: string,
  chapterIds: number[],
  mergedTitle?: string,
): Promise<ChapterRestructureResponse> {
  return postRestructure(bookId, 'merge', {
    chapterIds,
    ...(mergedTitle ? { mergedTitle } : {}),
  });
}

async function realSplitChapter(
  bookId: string,
  chapterId: number,
  afterSentenceId: number,
  newTitle?: string,
): Promise<ChapterRestructureResponse> {
  return postRestructure(bookId, 'split', {
    chapterId,
    afterSentenceId,
    ...(newTitle ? { newTitle } : {}),
  });
}

async function realReorderChapters(
  bookId: string,
  order: number[],
): Promise<ChapterRestructureResponse> {
  return postRestructure(bookId, 'reorder', { order });
}

/* Plan 70b — soft-hide / un-hide a set of chapters via Chapter.excluded.
   Sentence remap is identity; audio files are left on disk. */
async function realExcludeChapters(
  bookId: string,
  chapterIds: number[],
  excluded: boolean,
): Promise<ChapterRestructureResponse> {
  return postRestructure(bookId, 'exclude', { chapterIds, excluded });
}

/* Plan 70b — re-derive chapter titles by re-parsing the source manuscript
   AND opportunistically promoting the first non-dialogue sentence of any
   chapter still carrying a generic "Chapter N" title. */
async function realRefreshChapterTitles(
  bookId: string,
  options: { useFirstLine?: boolean } = {},
): Promise<ChapterRestructureResponse> {
  return postRestructure(bookId, 'refresh-titles', {
    useFirstLine: options.useFirstLine !== false,
  });
}

/* Mock implementations return deterministic shapes good enough for
   Vitest / Playwright. They don't model the slug-rewrite or audio-delete
   side effects; consumers should treat the response as authoritative for
   the new chapter list + sentence remap and re-fetch book-state if they
   need disk-level confirmation. */
async function mockMergeChapters(
  _bookId: string,
  chapterIds: number[],
  mergedTitle?: string,
): Promise<ChapterRestructureResponse> {
  await wait(80);
  const ids = [...chapterIds].sort((a, b) => a - b);
  return {
    chapters: [
      {
        id: 1,
        title: 'Chapter 1',
        slug: '01-chapter-1',
      },
      {
        id: ids[0],
        title: mergedTitle ?? `Merged ${ids.join('+')}`,
        slug: `${String(ids[0]).padStart(2, '0')}-merged`,
      },
    ],
    sentenceRemap: [],
  };
}

async function mockSplitChapter(
  _bookId: string,
  chapterId: number,
  _afterSentenceId: number,
  newTitle?: string,
): Promise<ChapterRestructureResponse> {
  await wait(80);
  return {
    chapters: [
      {
        id: chapterId,
        title: `Chapter ${chapterId}`,
        slug: `${String(chapterId).padStart(2, '0')}-mock`,
      },
      {
        id: chapterId + 1,
        title: newTitle ?? `Chapter ${chapterId} (cont.)`,
        slug: `${String(chapterId + 1).padStart(2, '0')}-mock-cont`,
      },
    ],
    sentenceRemap: [],
  };
}

async function mockReorderChapters(
  _bookId: string,
  order: number[],
): Promise<ChapterRestructureResponse> {
  await wait(80);
  return {
    chapters: order.map((_oldId, i) => ({
      id: i + 1,
      title: `Chapter ${i + 1}`,
      slug: `${String(i + 1).padStart(2, '0')}-mock`,
    })),
    sentenceRemap: [],
  };
}

async function mockExcludeChapters(
  _bookId: string,
  chapterIds: number[],
  excluded: boolean,
): Promise<ChapterRestructureResponse> {
  await wait(40);
  return {
    chapters: chapterIds.map((id) => ({
      id,
      title: `Chapter ${id}`,
      slug: `${String(id).padStart(2, '0')}-mock`,
      ...(excluded ? { excluded: true } : {}),
    })),
    sentenceRemap: [],
    warnings: [],
  };
}

async function mockRefreshChapterTitles(
  _bookId: string,
  _options: { useFirstLine?: boolean } = {},
): Promise<ChapterRestructureResponse> {
  await wait(80);
  return {
    chapters: [
      { id: 1, title: 'Chapter 1', slug: '01-chapter-1' },
      { id: 2, title: 'Chapter 2', slug: '02-chapter-2' },
    ],
    sentenceRemap: [],
    warnings: ['Re-derived 2 chapter titles from the source manuscript.'],
  };
}

/* Subset re-analysis. Re-runs Phase 0a + Phase 1 for just the requested
   chapters and merges into the existing cache. Used by the un-exclude
   flow in the Generate view: a chapter that was excluded at confirm
   time has no analysis on file, so this catches it up before audio
   generation. Streaming shape is identical to analyseManuscript, so we
   reuse the same AnalyseOpts callback contract. */
async function realRunAnalysisForChapters(
  manuscriptId: string,
  chapterIds: number[],
  {
    signal,
    onPhase,
    onLog,
    onHeartbeat,
    onEta,
    onCastUpdate,
    onChapterFailed,
    onChapterResolved,
    onThrottle,
    onSeriesPrior,
    onWarning,
    model,
    allowStage1Shrink,
    analyseWithoutSavedVoices,
    origin,
  }: AnalyseOpts = {},
): Promise<AnalyseResponse> {
  const res = await fetch(
    `/api/manuscripts/${encodeURIComponent(manuscriptId)}/analysis/chapters`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapterIds, model, allowStage1Shrink, analyseWithoutSavedVoices, origin }),
      signal,
    },
  );
  /* Same two connection-level codes as realAnalyseManuscript — the stream
     middleware subscribes through this reader too (kind: 'subset') and
     classifies on `code`, so a plain Error here would land in its generic
     terminal branch and paint a designed no-result exit as a dead run. */
  if (!res.ok) {
    /* #3435 — refused while the book has a main analysis run, live or still
       stopping; the server's message goes on the row. */
    const body = await res.text().catch(() => '');
    const refusal = analysisRefusalFromBody(res.status, body, ['main_analysis_running', 'chapters_restructuring']);
    if (refusal) throw refusal;
    throw new AnalysisError(
      bookInUseSentence(res.status, body) ?? `Subset analysis failed (${res.status}).`,
      ANALYSIS_STREAM_FAILED,
    );
  }
  if (!res.body) throw new AnalysisError(`Subset analysis failed (${res.status}).`, ANALYSIS_STREAM_FAILED);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: AnalyseResponse | null = null;

  /* Same handler as analyseManuscript — the server emits the identical
     event shapes so the frontend callback contract stays uniform. */
  const handle = (payload: AnalysisStreamEvent) => {
    if (payload.kind === 'phase') {
      if (typeof payload.phaseId === 'number' && typeof payload.progress === 'number') {
        onPhase?.({
          phaseId: payload.phaseId,
          progress: payload.progress,
          live: payload.live,
          model: typeof payload.model === 'string' ? payload.model : undefined,
          phaseModels: phaseModelsOf(payload),
          ...runEngineOf(payload),
        });
      }
    } else if (payload.kind === 'log') {
      if (typeof payload.phaseId === 'number' && typeof payload.message === 'string') {
        onLog?.({ phaseId: payload.phaseId, message: payload.message });
      }
    } else if (payload.kind === 'heartbeat') {
      if (
        typeof payload.phaseId === 'number' &&
        typeof payload.receivedBytes === 'number' &&
        typeof payload.charsPerSec === 'number' &&
        typeof payload.elapsedMs === 'number' &&
        typeof payload.sinceLastChunkMs === 'number'
      ) {
        onHeartbeat?.({
          phaseId: payload.phaseId,
          receivedBytes: payload.receivedBytes,
          charsPerSec: payload.charsPerSec,
          elapsedMs: payload.elapsedMs,
          sinceLastChunkMs: payload.sinceLastChunkMs,
          chapterIndex: payload.chapterIndex,
        });
      }
    } else if (payload.kind === 'cast-update') {
      if (Array.isArray(payload.characters)) {
        onCastUpdate?.({ characters: payload.characters });
      }
    } else if (payload.kind === 'eta') {
      if (typeof payload.remainingMs === 'number') {
        onEta?.({ remainingMs: payload.remainingMs });
      }
    } else if (payload.kind === 'chapter-failed') {
      if (typeof payload.chapterId === 'number' && typeof payload.message === 'string') {
        onChapterFailed?.({
          chapterId: payload.chapterId,
          message: payload.message,
          code: payload.code,
          remediation: payload.remediation,
          phase: payload.phase,
        });
      }
    } else if (payload.kind === 'chapter-resolved') {
      if (typeof payload.chapterId === 'number') {
        onChapterResolved?.({ chapterId: payload.chapterId });
      }
    } else if (payload.kind === 'throttle') {
      if (
        typeof payload.phaseId === 'number' &&
        typeof payload.chapterIndex === 'number' &&
        typeof payload.model === 'string' &&
        typeof payload.waitMs === 'number' &&
        (payload.reason === 'rpm' ||
          payload.reason === 'tpm' ||
          payload.reason === 'rpd' ||
          payload.reason === 'retry-after')
      ) {
        onThrottle?.({
          phaseId: payload.phaseId,
          chapterIndex: payload.chapterIndex,
          model: payload.model,
          waitMs: payload.waitMs,
          reason: payload.reason,
        });
      }
    } else if (payload.kind === 'series-prior') {
      if (typeof payload.count === 'number' && Array.isArray(payload.names)) {
        onSeriesPrior?.({
          count: payload.count,
          names: payload.names.filter((n): n is string => typeof n === 'string'),
        });
      }
    } else if (payload.kind === 'warning') {
      if (payload.code && payload.message) {
        onWarning?.({ code: payload.code, message: payload.message });
      }
    } else if (payload.kind === 'result' && payload.response) {
      result = payload.response;
    } else if (payload.kind === 'error') {
      throw withDraining(
        new AnalysisError(
          payload.message || 'Subset analysis failed.',
          payload.code ?? 'unknown',
          payload.detail,
          payload.prevCharCount,
          payload.nextCharCount,
          payload.remediation,
          payload.fixes,
        ),
        (payload as { draining?: unknown }).draining,
      );
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines = raw
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6));
      if (!dataLines.length) continue;
      const payload = JSON.parse(dataLines.join('\n')) as AnalysisStreamEvent;
      handle(payload);
    }
  }

  if (!result)
    throw new AnalysisError(
      'Subset analysis stream ended without a result event.',
      ANALYSIS_STREAM_NO_RESULT,
    );
  return result;
}

async function mockRunAnalysisForChapters(
  _manuscriptId: string,
  _chapterIds: number[],
  opts: AnalyseOpts = {},
): Promise<AnalyseResponse> {
  await wait(120);
  mockRefuseDamagedVoices(opts);
  /* Mocks don't have a meaningful subset behaviour — return the canned
     analysis so callers can wire the call without crashing in dev. */
  return ANALYSIS_NORTHERN_STAR;
}

async function realGetVoiceSample({
  voiceId,
  voice,
  modelKey,
  text,
  characterHint,
}: VoiceSampleArgs): Promise<VoiceSample> {
  const res = await fetch(`/api/voices/${encodeURIComponent(voiceId)}/sample`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelKey, voice, text, characterHint }),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { message?: string }).message ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Sample synthesis failed (${res.status}).`);
  }
  return res.json();
}

/* Raw-speaker audition — bypasses the attribute picker so the user can
   preview an unmodified model voice (Base voices tab + family-header Play).
   The synthetic voiceId in the URL is just a routing carrier; the server
   caches by (engine, speakerName) regardless. */
async function realGetBaseVoiceSample({
  engine,
  speakerName,
  modelKey,
  text,
}: BaseVoiceSampleArgs): Promise<VoiceSample> {
  const carrier = `raw-${engine}-${speakerName}`;
  const res = await fetch(`/api/voices/${encodeURIComponent(carrier)}/sample`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelKey, rawEngine: engine, rawSpeaker: speakerName, text }),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { message?: string }).message ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Base voice sample failed (${res.status}).`);
  }
  return res.json();
}

/* Real SSE reader for chapter generation. Mirrors the analysis-stream pattern
   above: open a long-running POST, parse `data: <json>` frames, dispatch each
   payload to onTick. Returns a canceller that aborts the fetch.

   Plan 102 — auto-reconnect on unexpected stream end. Two failure modes today
   would surface as "Worker has gone quiet" until pause-and-resume: (a) `tsx
   watch` restarts the Node server during dev, (b) the server bounces in
   production (Node OOM, manual restart). Both close the SSE without an
   `idle` tick — the server-side `RunningJob` keeps generating (or restarts
   from disk state) but the frontend stops listening. The reconnect loop
   below reopens the same POST so the server emits its `resume_from` ack and
   the queue keeps draining. Bounded by RECONNECT_MAX_ATTEMPTS and gated on
   "we never saw an idle tick" — a clean idle is the only signal that the
   run drained naturally, in which case there's nothing to reconnect to.
   Absorbs the former SSE-survival backlog item (plan 102). */
const RECONNECT_MAX_ATTEMPTS = 5;
const RECONNECT_BACKOFF_MS = [500, 1000, 2000, 4000, 8000];

function realStreamGeneration({
  bookId,
  modelKey,
  chapterIds,
  force,
  queueEntryId,
  fallbackConfirmed,
  review,
  onRequest,
  onTick: rawOnTick,
}: StreamArgs): () => void {
  const onTick = safeOnTick(rawOnTick);
  const controller = new AbortController();
  let attempt = 0;
  let sawIdle = false;
  let sawAnyTick = false;
  let cancelled = false;
  /* Set by any exit that isn't a clean idle-terminated drain, so the single
     terminal-handling block after the reconnect loop (below) knows what
     reason to report. Left unset for the "no idle after repeated reconnects"
     exhaustion exit (shape D), which gets its own stable default there. */
  let failureReason: string | undefined;
  /* #3436, #6598 -- set when this is not a failure of the chapter: the start was refused with a 409
     that means "not started" (the book is busy, or the queue is paused), or the last request of a
     queue entry was lost on the network. */
  let failureCode: NotAChapterFailure | undefined;
  /* Track whether the controller has aborted so the inner catch can
     distinguish "user clicked stop" (AbortError) from "fetch died mid-stream
     and we want to reconnect". */
  controller.signal.addEventListener('abort', () => {
    cancelled = true;
  });

  const openOnce = async (): Promise<{ shouldReconnect: boolean }> => {
    failureCode = undefined;
    try {
      onRequest?.();
      const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/generation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelKey,
          chapterIds,
          force,
          ...(queueEntryId ? { queueEntryId } : {}),
          ...(fallbackConfirmed ? { fallbackConfirmed: true } : {}),
          ...(review ? { review } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const detail = await res.text().catch(() => '');
        /* Recorded, not emitted here — the terminal-handling block after the
           reconnect loop (below) delivers the chapter_failed + idle pair once,
           whichever shape produced it. */
        const busy = bookBusySentence(res.status, detail);
        const paused = refusalSentence(res.status, detail, 'queue_paused');
        failureReason =
          busy ?? paused ?? `Generation stream failed (${res.status}): ${detail || res.statusText}`;
        failureCode = busy != null ? 'book-busy' : paused != null ? 'queue-paused' : undefined;
        return { shouldReconnect: false };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buffer.indexOf('\n\n')) >= 0) {
          const raw = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const dataLines = raw
            .split('\n')
            .filter((l) => l.startsWith('data: '))
            .map((l) => l.slice(6));
          if (!dataLines.length) continue;
          try {
            const payload = JSON.parse(dataLines.join('\n')) as GenerationTick;
            sawAnyTick = true;
            if (payload.type === 'idle') sawIdle = true;
            onTick(payload);
          } catch (e) {
            console.warn('[api] malformed generation tick:', dataLines.join('\n'), e);
          }
        }
      }
      /* Stream ended cleanly (reader returned done: true). Reconnect only
         when we haven't seen `idle` yet AND we saw at least one real tick
         (so we know the server was alive — a 0-tick close is more likely a
         setup error than a mid-flight bounce). */
      return { shouldReconnect: !cancelled && !sawIdle && sawAnyTick };
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') return { shouldReconnect: false };
      /* #6598 -- an HTTP answer never lands here, so this is the network. Only the queue
         dispatcher can find out what became of the render. */
      if (queueEntryId) failureCode = 'connection-lost';
      /* Network error / server bounce mid-stream lands here. If we'd already
         seen ticks, reconnect — the queue likely still has work. Otherwise
         the failure is the first POST itself; recorded for the terminal
         handling below rather than surfaced here directly. */
      if (sawAnyTick && !sawIdle) {
        return { shouldReconnect: true };
      }
      failureReason = (e as Error).message || 'Generation stream failed.';
      return { shouldReconnect: false };
    }
  };

  void (async () => {
    while (attempt < RECONNECT_MAX_ATTEMPTS) {
      const { shouldReconnect } = await openOnce();
      if (!shouldReconnect || cancelled) break;
      const backoff = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)];
      attempt += 1;
      if (attempt >= RECONNECT_MAX_ATTEMPTS) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          controller.signal.removeEventListener('abort', cancelDuringWait);
          resolve();
        }, backoff);
        const cancelDuringWait = () => {
          clearTimeout(timer);
          resolve();
        };
        controller.signal.addEventListener('abort', cancelDuringWait);
      });
      if (cancelled) break;
    }
    /* Terminal handling, in one place, for every shape that gives up without
       ever seeing the server's own `idle` — a non-OK response, a zero-tick
       clean close, a first-fetch throw, or reconnect-attempt exhaustion. A
       caller cancel (`cancelled`) and a clean idle-terminated drain
       (`sawIdle`) both emit nothing here; every other give-up delivers
       exactly one `chapter_failed` (mirroring the server's own terminal
       shape) followed by exactly one `idle`, so the dispatcher always frees
       the worker slot. */
    if (!cancelled && !sawIdle) {
      onTick({
        type: 'chapter_failed',
        ...(chapterIds?.length === 1 ? { chapterId: chapterIds[0] } : {}),
        errorReason: failureReason ?? 'Generation stream ended without completing.',
        ...(failureCode ? { errorCode: failureCode } : {}),
      });
      onTick({ type: 'idle' });
    }
  })();

  return () => controller.abort();
}

/* fs-26 — per-character splice. One short-lived SSE POST per chapter; resolves
   when the stream ends. Unlike generation there's no reconnect — a splice is
   quick, so a dropped stream surfaces as a failure tick and the caller retries
   that chapter if it wants. */
async function realStreamSplice({
  bookId,
  chapterId,
  mode,
  characterId,
  gainDb,
  segmentIndices,
  modelKey,
  onTick,
  signal,
}: SpliceArgs): Promise<void> {
  try {
    const res = await fetch(
      `/api/books/${encodeURIComponent(bookId)}/chapters/${chapterId}/splice`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          characterId,
          ...(gainDb !== undefined ? { gainDb } : {}),
          ...(segmentIndices ? { segmentIndices } : {}),
          ...(modelKey ? { modelKey } : {}),
        }),
        signal,
      },
    );
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => '');
      /* Task 9 (#2246) — a 409 whose body marks an unset book language opens
         the language-guard modal instead of a generic splice error. The retry
         replays this same call once a language is chosen and saved. */
      if (
        !res.ok &&
        isLanguageUnsetBody(res.status, body) &&
        emitLanguageGuard({
          selector: { bookId },
          shape: '409',
          onRetry: () =>
            realStreamSplice({
              bookId,
              chapterId,
              mode,
              characterId,
              gainDb,
              segmentIndices,
              modelKey,
              onTick,
              signal,
            }),
        })
      ) {
        return;
      }
      onTick({
        type: 'chapter_failed',
        chapterId,
        errorReason:
          bookBusySentence(res.status, body) ?? `Splice failed (${res.status}): ${body || res.statusText}`,
      });
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const dataLines = raw
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6));
        if (!dataLines.length) continue;
        try {
          onTick(JSON.parse(dataLines.join('\n')) as SpliceTick);
        } catch (e) {
          console.warn('[api] malformed splice tick:', dataLines.join('\n'), e);
        }
      }
    }
  } catch (e) {
    if ((e as { name?: string })?.name === 'AbortError') return;
    onTick({
      type: 'chapter_failed',
      chapterId,
      errorReason: (e as Error).message ?? 'Splice failed.',
    });
  }
}

/* Plan 179 — per-chapter audio-QA scan-and-repair. Same short-lived SSE-POST
   shape as realStreamSplice (the repair runs THROUGH the fs-26 splice engine
   server-side), so it deliberately reuses that frame-parsing idiom rather than
   introducing a third one. `dryRun: false` — the Listen-view affordance is
   "fix it", not "tell me about it"; `modelKey` is omitted so the server
   defaults to the model the chapter was actually rendered with. */
async function realStreamQaRepair({
  bookId,
  chapterId,
  onTick,
  signal,
}: QaRepairArgs): Promise<void> {
  try {
    const res = await fetch(
      `/api/books/${encodeURIComponent(bookId)}/chapters/${chapterId}/audio-qa-repair`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false }),
        signal,
      },
    );
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => '');
      /* Task 9 (#2246) — a 409 whose body marks an unset book language opens
         the language-guard modal instead of a generic repair error. The retry
         replays this same call once a language is chosen and saved. */
      if (
        !res.ok &&
        isLanguageUnsetBody(res.status, body) &&
        emitLanguageGuard({
          selector: { bookId },
          shape: '409',
          onRetry: () => realStreamQaRepair({ bookId, chapterId, onTick, signal }),
        })
      ) {
        return;
      }
      onTick({
        type: 'chapter_failed',
        chapterId,
        errorReason:
          bookBusySentence(res.status, body) ??
          `Audio repair failed (${res.status}): ${body || res.statusText}`,
      });
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const dataLines = raw
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6));
        if (!dataLines.length) continue;
        try {
          onTick(JSON.parse(dataLines.join('\n')) as QaRepairTick);
        } catch (e) {
          console.warn('[api] malformed qa-repair tick:', dataLines.join('\n'), e);
        }
      }
    }
  } catch (e) {
    if ((e as { name?: string })?.name === 'AbortError') return;
    onTick({
      type: 'chapter_failed',
      chapterId,
      errorReason: (e as Error).message ?? 'Audio repair failed.',
    });
  }
}

/* #3436 — generation / splice / audio-QA repair answer 409 `book_busy` (a JSON body whose
   `error` is the sentence to show) while an analysis is live for the book. Returns that
   sentence, or null for any other failure so the caller keeps its status-prefixed reason. */
function bookBusySentence(status: number, body: string): string | null {
  return refusalSentence(status, body, 'book_busy');
}

/* The `error` sentence of a 409 whose body carries `code`, else null. */
function refusalSentence(status: number, body: string, code: string): string | null {
  if (status !== 409) return null;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; code?: unknown };
    return parsed.code === code && typeof parsed.error === 'string' ? parsed.error : null;
  } catch {
    return null;
  }
}

/* Real Pause endpoint. Posted by generation-stream-middleware on
   setPaused(true) so the server stops the in-flight run cleanly — the
   server-side abort flips synthesiseChapter's signal, the loop breaks,
   and all attached SSE subscribers receive a final `idle` tick.

   Decoupled from closing the SSE on purpose: browser reload also closes
   the SSE, but the user has not paused. Server treats SSE close as
   "unsubscribe this observer" and only stops the job when this explicit
   POST arrives. */
async function realPauseGeneration({ bookId }: { bookId: string }): Promise<void> {
  /* Fire-and-forget — we don't block the UI on the response. If the
     request fails, the worst case is the run keeps going for an extra
     few seconds until the SSE finishes naturally; the user can hit
     Pause again. */
  await fetch(`/api/books/${encodeURIComponent(bookId)}/generation/pause`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).catch((err) => {
    console.warn('[api] pauseGeneration failed:', err);
  });
}

/* Mock counterpart — no server to talk to, but we still want the test
   harness to verify the middleware calls this on setPaused. Resolves
   instantly. */
async function mockPauseGeneration(_: { bookId: string }): Promise<void> {
  return Promise.resolve();
}

/* Real Pause endpoint for analysis. Mirrors realPauseGeneration: posts
   to the server's sticky /analysis/pause endpoint so the in-flight
   analyzer loop's controller aborts. Decoupled from closing the SSE
   because B1 made the server treat SSE close as "unsubscribe this
   observer" rather than "abort the job" — the only ways to actually
   stop the job server-side are this endpoint or a `fresh: true` POST
   displacement.
   Idempotent server-side: returns 200 with paused:false when no job
   is running, so a double-click on Pause doesn't 404. */
async function realPauseAnalysis({ manuscriptId }: { manuscriptId: string }): Promise<void> {
  await fetch(`/api/manuscripts/${encodeURIComponent(manuscriptId)}/analysis/pause`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).catch((err) => {
    console.warn('[api] pauseAnalysis failed:', err);
  });
}

/* ── "Design full cast" bulk-design job (server-owned SSE) ──────────────────
   A single per-book server job designs a Qwen voice for every "Needs voice"
   character, streaming progress over SSE. `startCastDesign` opens the job
   (POST with the id list); `subscribeCastDesign` re-attaches to an in-flight
   one after a browser reload (bare POST, no list). Both share one SSE reader.
   The stream parser mirrors `realAnalyseManuscript`'s `data: <json>` framing. */

export interface CastDesignCallbacks {
  signal?: AbortSignal;
  /** Replayed once on (re)subscribe to a live job so the pill can seed counters. */
  onResumeFrom?: (e: { total: number; done: number; currentName: string | null }) => void;
  /** A character's design is starting. */
  onProgress?: (e: { characterId: string; name: string; done: number; total: number }) => void;
  /** Throttled (~6s) liveness tick during a long single design. */
  onHeartbeat?: (e: { characterId: string }) => void;
  /** A character was designed + persisted; `voiceId` is the bespoke qwen name.
      srv-43: `voiceUuid` is present when the single-design SSE path emits it. */
  onCharacterDesigned?: (e: { characterId: string; voiceId: string; voiceUuid?: string; separated?: boolean; castVoices?: CastVoice[]; followers?: ApiComponents['schemas']['VoiceFollowers']; }) => void;
  /** fe-32 — a designed emotion VARIANT was persisted (bulk job). */
  onVariantDesigned?: (e: { characterId: string; emotion: Emotion; voiceId: string; viaFallback?: boolean; fallbackReason?: 'not-installed' | 'corrupt'; castVoices?: CastVoice[] }) => void;
  /** A character was skipped (already had a Qwen voice when its turn came). */
  onCharacterSkipped?: (e: { characterId: string }) => void;
  /** A character's design failed; the run continues past it. */
  onCharacterFailed?: (e: { characterId: string; name: string; errorReason: string }) => void;
  /** Terminal: the run finished (or there was nothing to do). */
  onIdle?: (e: {
    done: number;
    total: number;
    skipped: number;
    /** GATE 2 C-6 — the subset of `skipped` that the clone-protection guard
        refused to touch (already cloned on qwen or coqui), named so the
        terminal summary can say WHO was protected and why, not just fold
        them into the bare `skipped` count. `server/src/routes/cast-design.ts`
        `job.clonedSkips`. */
    clonedSkips: Array<{ characterId: string; name: string }>;
    failures: Array<{ characterId: string; name: string; error: string }>;
  }) => void;
  /** Catastrophic abort (NOT a per-character failure). */
  onError?: (e: {
    code: string;
    message: string;
    /** A single design's `clone_protected` refusal after its uuid step separated the
        row: the separation persists, so the event names the row and its new uuid. */
    characterId?: string;
    voiceUuid?: string;
    separated?: boolean;
    castVoices?: CastVoice[];
  }) => void;
  /** Single-design sub-phase tick (honest progress). */
  onPhase?: (e: { characterId: string; phase: DesignPhase }) => void;
  /** Single re-design finished — preview staged, awaiting A/B compare. */
  onPreviewReady?: (e: {
    characterId: string;
    name: string;
    previewVoiceId: string;
    previewUrl: string;
    persona: string;
    /** srv-43: uuid of the character's bespoke voice file — lets the drawer
        resolve the uuid-keyed cache entry before the next cast refetch. */
    voiceUuid?: string;
    /** #4067 — the design first separated a declined row onto a voice of its own
        (new uuid, qwen slot renamed); see SingleDesignEvent. `castVoices` then bring
        the emotion variants that moved with it (#6867). */
    separated?: boolean;
    castVoices?: CastVoice[];
  }) => void;
  /** Single-design (re)subscribe seed — replayed once on reload re-attach so the
      slice can open a single snapshot at the right character + phase. */
  onResumeSingle?: (e: {
    characterId: string;
    name: string;
    mode: 'first' | 'redesign';
    phase: DesignPhase;
  }) => void;
}

interface CastDesignStreamEvent {
  followers?: ApiComponents['schemas']['VoiceFollowers'];
  type: string;
  total?: number;
  done?: number;
  skipped?: number;
  /** GATE 2 C-6 — carried on the `idle` frame; see `CastDesignCallbacks.onIdle`. */
  clonedSkips?: Array<{ characterId: string; name: string }>;
  currentName?: string | null;
  characterId?: string;
  name?: string;
  voiceId?: string;
  emotion?: Emotion;
  errorReason?: string;
  failures?: Array<{ characterId: string; name: string; error: string }>;
  code?: string;
  message?: string;
  phase?: DesignPhase;
  previewVoiceId?: string;
  previewUrl?: string;
  persona?: string;
  voiceUuid?: string;
  separated?: boolean;
  mode?: 'first' | 'redesign';
  url?: string;
  viaFallback?: boolean;
  fallbackReason?: 'not-installed' | 'corrupt';
  castVoices?: CastVoice[];
}

/** Status of a possibly-live design job (the layout cold-boot probe reads this
    to decide whether to re-subscribe after a reload). */
export interface CastDesignStatus {
  active: boolean;
  total?: number;
  done?: number;
  skipped?: number;
  currentName?: string | null;
  state?: 'running' | 'done' | 'halted';
  failures?: Array<{ characterId: string; name: string; error: string }>;
}

/* #2051 — the `handle()` switch below (and CastDesignCallbacks/
   CastDesignStatus above it) is a HAND-WRITTEN mirror of the generated
   `CastDesignEvent`/`SingleDesignEvent` unions in api-types.ts, not derived
   from them. Deliberate, not an oversight: this is a permissive wire parser
   feeding narrow per-event callbacks (one optional handler per event, most
   fields renamed/reshaped on the way through — e.g. `character_designed`'s
   `voiceId` fans out to `onCharacterDesigned`'s differently-shaped payload),
   so the generated discriminated union isn't a drop-in the way a 1:1 REST
   mirror would be (see #1883/plan 270) — forcing that swap would mean
   deciding how a permissive parser narrows into a generated union, which is
   design work a much smaller guard already makes unnecessary.
   `src/lib/api.design-sse-event-types.test.ts` is that guard: it cross-checks
   the switch's `case` labels against `CastDesignEvent['type'] |
   SingleDesignEvent['type']` in api-types.ts, so a tenth event type reaching
   the generated types without a matching `case` here fails a test — see that
   file's header for what the guard does and does NOT catch. */
export async function readCastDesignStream(res: Response, cb: CastDesignCallbacks): Promise<void> {
  if (!res.ok || !res.body) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Cast-design stream failed (${res.status}).`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const handle = (e: CastDesignStreamEvent) => {
    switch (e.type) {
      case 'resume_from':
        if (e.mode === 'first' || e.mode === 'redesign') {
          // single-design reload re-attach
          cb.onResumeSingle?.({
            characterId: e.characterId ?? '',
            name: e.name ?? e.characterId ?? '',
            mode: e.mode,
            phase: (DESIGN_PHASE_ORDER as string[]).includes(e.phase as string) ? e.phase! : 'designing',
          });
        } else {
          cb.onResumeFrom?.({
            total: e.total ?? 0,
            done: e.done ?? 0,
            currentName: e.currentName ?? null,
          });
        }
        break;
      case 'phase':
        if (
          typeof e.characterId === 'string' &&
          (DESIGN_PHASE_ORDER as string[]).includes(e.phase as string)
        )
          cb.onPhase?.({ characterId: e.characterId, phase: e.phase! });
        break;
      case 'designed':
        if (typeof e.characterId === 'string' && typeof e.voiceId === 'string')
          cb.onCharacterDesigned?.({
            characterId: e.characterId,
            voiceId: e.voiceId,
            voiceUuid: e.voiceUuid,
            separated: e.separated,
            ...(e.castVoices ? { castVoices: e.castVoices } : {}),
            ...(e.followers ? { followers: e.followers } : {}),
          });
        break;
      case 'preview_ready':
        if (
          typeof e.characterId === 'string' &&
          typeof e.previewVoiceId === 'string' &&
          typeof e.previewUrl === 'string'
        )
          cb.onPreviewReady?.({
            characterId: e.characterId,
            name: e.name ?? e.characterId,
            previewVoiceId: e.previewVoiceId,
            previewUrl: e.previewUrl,
            persona: e.persona ?? '',
            voiceUuid: e.voiceUuid,
            separated: e.separated,
            ...(e.castVoices ? { castVoices: e.castVoices } : {}),
          });
        break;
      case 'progress':
        if (typeof e.characterId === 'string')
          cb.onProgress?.({
            characterId: e.characterId,
            name: e.name ?? e.characterId,
            done: e.done ?? 0,
            total: e.total ?? 0,
          });
        break;
      case 'heartbeat':
        if (typeof e.characterId === 'string') cb.onHeartbeat?.({ characterId: e.characterId });
        break;
      case 'character_designed':
        if (typeof e.characterId === 'string' && typeof e.voiceId === 'string')
          cb.onCharacterDesigned?.({
            characterId: e.characterId,
            voiceId: e.voiceId,
            ...(e.castVoices ? { castVoices: e.castVoices } : {}),
            ...(e.followers ? { followers: e.followers } : {}),
          });
        break;
      case 'variant_designed':
        if (
          typeof e.characterId === 'string' &&
          typeof e.emotion === 'string' &&
          typeof e.voiceId === 'string'
        )
          cb.onVariantDesigned?.({
            characterId: e.characterId,
            emotion: e.emotion as Emotion,
            voiceId: e.voiceId,
            ...(e.viaFallback ? { viaFallback: true, fallbackReason: e.fallbackReason } : {}),
            ...(e.castVoices ? { castVoices: e.castVoices } : {}),
          });
        break;
      case 'character_skipped':
        if (typeof e.characterId === 'string')
          cb.onCharacterSkipped?.({ characterId: e.characterId });
        break;
      case 'character_failed':
        if (typeof e.characterId === 'string')
          cb.onCharacterFailed?.({
            characterId: e.characterId,
            name: e.name ?? e.characterId,
            errorReason: e.errorReason ?? 'Voice design failed.',
          });
        break;
      case 'idle':
        cb.onIdle?.({
          done: e.done ?? 0,
          total: e.total ?? 0,
          skipped: e.skipped ?? 0,
          clonedSkips: e.clonedSkips ?? [],
          failures: e.failures ?? [],
        });
        break;
      case 'error':
        cb.onError?.({
          code: e.code ?? 'unknown',
          message: e.message ?? 'Cast design failed.',
          characterId: e.characterId,
          voiceUuid: e.voiceUuid,
          separated: e.separated,
          ...(e.castVoices ? { castVoices: e.castVoices } : {}),
        });
        break;
      default:
        break;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines = raw
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6));
      if (!dataLines.length) continue;
      handle(JSON.parse(dataLines.join('\n')) as CastDesignStreamEvent);
    }
  }
}

export async function realStartCastDesign(
  bookId: string,
  {
    characterIds,
    modelKey,
    scope,
    variantTasks,
  }: {
    characterIds: string[];
    modelKey: string;
    scope?: 'bases' | 'variants' | 'both';
    variantTasks?: { characterId: string; emotions: Emotion[] }[];
  },
  cb: CastDesignCallbacks,
): Promise<void> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/design`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ characterIds, modelKey, scope, variantTasks }),
    signal: cb.signal,
  });
  await readCastDesignStream(res, cb);
}

async function realSubscribeCastDesign(bookId: string, cb: CastDesignCallbacks): Promise<void> {
  /* Bare POST (no characterIds) — the server re-subscribes to the in-flight
     job and replays `resume_from`, or idles immediately if none is live. */
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/design`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: cb.signal,
  });
  await readCastDesignStream(res, cb);
}

async function realGetCastDesignStatus(bookId: string): Promise<CastDesignStatus> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/design/status`);
  if (!res.ok) return { active: false };
  return (await res.json()) as CastDesignStatus;
}

export interface SingleDesignArgs {
  characterId: string;
  persona: string;
  sampleVoiceId: string;
  modelKey: string;
  preview: boolean;
}

async function realStartSingleDesign(
  bookId: string,
  args: SingleDesignArgs,
  cb: CastDesignCallbacks,
): Promise<void> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/cast/${encodeURIComponent(args.characterId)}/design-voice/stream`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        persona: args.persona,
        sampleVoiceId: args.sampleVoiceId,
        modelKey: args.modelKey,
        preview: args.preview,
      }),
      signal: cb.signal,
    },
  );
  await readCastDesignStream(res, cb);
}

async function realSubscribeSingleDesign(bookId: string, cb: CastDesignCallbacks): Promise<void> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/design-single/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: cb.signal,
  });
  await readCastDesignStream(res, cb);
}

export interface SingleDesignStatus {
  active: boolean;
  characterId?: string;
  name?: string;
  mode?: 'first' | 'redesign';
  phase?: DesignPhase;
}

async function realGetSingleDesignStatus(bookId: string): Promise<SingleDesignStatus> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/design-single/status`);
  if (!res.ok) return { active: false };
  return (await res.json()) as SingleDesignStatus;
}

async function mockStartSingleDesign(
  _bookId: string,
  args: SingleDesignArgs,
  cb: CastDesignCallbacks,
): Promise<void> {
  for (const phase of ['loading-model', 'designing', 'distilling', 'rendering'] as const) {
    cb.onPhase?.({ characterId: args.characterId, phase });
    await wait(60);
  }
  if (args.preview) {
    cb.onPreviewReady?.({
      characterId: args.characterId,
      name: args.characterId,
      previewVoiceId: `qwen-${args.characterId}-preview`,
      previewUrl: `/mock/${args.characterId}-preview.mp3`,
      persona: args.persona,
    });
  } else {
    cb.onCharacterDesigned?.({
      characterId: args.characterId,
      voiceId: `qwen-${args.characterId}`,
    });
  }
  cb.onIdle?.({ done: args.preview ? 0 : 1, total: 1, skipped: 0, clonedSkips: [], failures: [] });
}

async function mockSubscribeSingleDesign(_bookId: string, cb: CastDesignCallbacks): Promise<void> {
  cb.onIdle?.({ done: 0, total: 0, skipped: 0, clonedSkips: [], failures: [] });
}

async function mockGetSingleDesignStatus(_bookId: string): Promise<SingleDesignStatus> {
  return { active: false };
}

async function realPauseCastDesign(bookId: string): Promise<void> {
  await fetch(`/api/books/${encodeURIComponent(bookId)}/cast/design/pause`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).catch((err) => {
    console.warn('[api] pauseCastDesign failed:', err);
  });
}

/* Mock bulk-design — emits a short deterministic sequence (one designed voice
   per character id, plus variant_designed per emotion variant) with small
   delays so the e2e can observe the pill ticking and the rows flipping to
   "Designed". Honors scope: 'bases'=bases only, 'variants'=variants only,
   'both'=both (default). */
async function mockStartCastDesign(
  _bookId: string,
  {
    characterIds,
    scope,
    variantTasks,
  }: {
    characterIds: string[];
    modelKey: string;
    scope?: 'bases' | 'variants' | 'both';
    variantTasks?: { characterId: string; emotions: Emotion[] }[];
  },
  cb: CastDesignCallbacks,
): Promise<void> {
  const baseIds = scope === 'variants' ? [] : characterIds;
  const vTasks = scope === 'bases' ? [] : (variantTasks ?? []);
  const total = baseIds.length + vTasks.reduce((n, t) => n + t.emotions.length, 0);
  let done = 0;
  for (const characterId of baseIds) {
    if (cb.signal?.aborted) return;
    cb.onProgress?.({ characterId, name: characterId, done, total });
    await wait(120);
    if (cb.signal?.aborted) return;
    cb.onCharacterDesigned?.({ characterId, voiceId: `qwen-${characterId}` });
    done += 1;
  }
  for (const t of vTasks) {
    for (const emotion of t.emotions) {
      if (cb.signal?.aborted) return;
      cb.onProgress?.({ characterId: t.characterId, name: t.characterId, done, total });
      await wait(120);
      if (cb.signal?.aborted) return;
      cb.onVariantDesigned?.({
        characterId: t.characterId,
        emotion,
        voiceId: `qwen-${t.characterId}__${emotion}`,
      });
      done += 1;
    }
  }
  cb.onIdle?.({ done, total, skipped: 0, clonedSkips: [], failures: [] });
}

async function mockSubscribeCastDesign(_bookId: string, cb: CastDesignCallbacks): Promise<void> {
  /* No live job to re-attach to under mocks — idle immediately. */
  cb.onIdle?.({ done: 0, total: 0, skipped: 0, clonedSkips: [], failures: [] });
}

async function mockGetCastDesignStatus(_bookId: string): Promise<CastDesignStatus> {
  return { active: false };
}

async function mockPauseCastDesign(_bookId: string): Promise<void> {
  return Promise.resolve();
}

async function mockPauseAnalysis(_: { manuscriptId: string }): Promise<void> {
  return Promise.resolve();
}

/* fs-23 — In-app Model Manager. Mirrors server/src/routes/models-inventory.ts
   (these /api/models routes are local-ops only, not in the OpenAPI contract, so
   the shape is hand-mirrored rather than generated). */
export type ModelInventoryId =
  | 'kokoro'
  | 'qwen-base'
  | 'qwen-base17'
  | 'qwen-design'
  | 'coqui'
  | 'whisper'
  | `ollama:${string}`;

export interface ModelInventoryItem {
  id: ModelInventoryId;
  kind: 'tts' | 'analyzer' | 'asr';
  label: string;
  present: boolean;
  sizeBytes: number | null;
  diskPath: string | null;
  loaded: boolean;
  installState?: 'ready' | 'package-missing' | 'package-broken' | 'weights-missing' | 'not-installed' | 'loaded';
  tier?: 'standard' | 'secondary';
  isDefaultEngine: boolean;
  isFallbackEngine: boolean;
  removable: boolean;
  updatable: boolean;
  integrity?: 'verified' | 'unpinned' | 'mismatch';
  /* Analyzer-only: resolved per-model keep-alive (seconds) and whether the
     value is a user override (vs coded default). Absent for tts/asr rows. */
  keepAliveSeconds?: number;
  keepAliveIsOverride?: boolean;
}

export interface ModelInventoryResponse {
  ts: string;
  sidecarReachable: boolean;
  items: ModelInventoryItem[];
}

export type ModelRemovalResult =
  | { ok: true; id: string; removed: boolean; freedBytes: number }
  | { ok: false; code?: string; error?: string; remediation?: string };

export interface SidecarHealth {
  status: 'reachable' | 'unreachable';
  url: string;
  engines?: string[];
  error?: string;
  /* Which layer reported the failure. The frontend's fetch can't reach the
     sidecar daemon directly — it always goes through the Node Express
     proxy at :8080. So an `unreachable` can mean two different things:
     - `proxy: 'node'`  — Vite couldn't reach :8080 (Node server crashed,
                          5xx from Vite, network error). Recovery: restart Node.
     - `proxy: 'sidecar'` — Node reached :8080 fine but :8080 couldn't
                            reach :9000. Recovery: restart sidecar.
     Reachable responses always come from `proxy: 'sidecar'` since the
     payload is the daemon's own self-report. Older Node servers don't
     emit this field, so the frontend tolerates absence and falls back
     to a generic "unreachable" message. */
  proxy?: 'node' | 'sidecar';
  /* #4961 — the server's boot-time Coqui text-splitting auto-install (spacy,
     SudachiPy). Present only when it ran; also on `unreachable` replies, since
     it runs before the sidecar is spawned. */
  coquiExtras?: { status: 'installing' | 'installed' | 'failed'; message: string };
  /* #6426 — the server stopped trying to restart the unreachable voice engine. */
  ttsDown?: boolean;
  /* `ttsDown` because of a code-43 trip, which the restart route cannot recover. */
  ttsTripped?: boolean;
  /** Set with `ttsTripped` when the RAM limit caused the last exit (#6775). */
  ttsRamLimit?: boolean;
  /* #6319 — where the graphics card library for Whisper stands. Present only
     when Whisper is set to the card and there is something to say. */
  whisperGpu?: {
    status: 'missing' | 'installing' | 'installed' | 'failed' | 'not-working';
    message: string;
  };
  /* #6319 — the voice engine's own answer: can Whisper use the card. null on an
     older sidecar, or when it is set to the CPU. */
  asrGpuReady?: boolean | null;
  /* Load-state surface added when the sidecar grew /load + /unload endpoints
     (see server/tts-sidecar/main.py). Older sidecars don't ship these, so
     the proxy defaults them to `false` / `null` and the UI can treat them
     as authoritative.

     `modelLoaded` / `loading` stay Coqui-specific for back-compat (the
     Coqui pill polls them); `kokoroLoaded` / `kokoroLoading` are the
     Kokoro pair, added when Kokoro got its own in-app Stop pill;
     `qwenLoaded` / `qwenLoading` are the Qwen pair (plan 108, bespoke
     per-character engine). All three pairs fan out from the same /health
     response so useTtsLifecycle stays on one poll per tick. */
  modelLoaded?: boolean;
  loading?: boolean;
  kokoroLoaded?: boolean;
  kokoroLoading?: boolean;
  qwenLoaded?: boolean;
  qwenBase17Loaded?: boolean;
  /** 1.7B base WEIGHTS present on disk — distinct from `qwenBase17Loaded`,
      which is residency. The tier picker gates on this: the 1.7B base is a
      separate download (tts-sidecar `_qwen_base17_weights_present`). */
  qwenBase17WeightsPresent?: boolean;
  qwenLoading?: boolean;
  /* Qwen install-state, distinct from load-state (qwenLoaded). Drives the
     conditional default (Qwen-when-installed) + the install-check warning:
     - 'not-installed'   — qwen_tts pip package absent
     - 'weights-missing' — package present, Base weights not yet downloaded
     - 'ready'           — package + weights present, model not resident
     - 'loaded'          — Base model resident in VRAM
     An older sidecar omits the field; the Node proxy normalises absence to
     'not-installed' so a stale build never reports Qwen as usable. */
  qwenPackageInstalled?: boolean;
  qwenWeightsPresent?: boolean;
  qwenInstallState?: 'not-installed' | 'weights-missing' | 'ready' | 'loaded';
  /* fs-52 — pip-importability only (NOT weights-present); see the
     caption-export modal's Word-mode gate. Absent on an older server. */
  whisperPackageInstalled?: boolean;
  /* ASR (Whisper) model-watch state (srv-31). Display-only — Whisper loads
     lazily on /transcribe and idle-evicts, so there is no Load/Stop pill, just a
     resident indicator. `asrEnabled` is the server's SEG_ASR_ENABLED (gates
     whether the ASR pill shows at all); `asrDevice` is 'cpu' | 'cuda'. Absent on
     an older server → false / null. */
  asrEnabled?: boolean;
  asrLoaded?: boolean;
  asrDevice?: string | null;
  /* #2131 — the Whisper model name the running sidecar last failed to load; null when
     none failed or one is loaded. Absent on an older server or an unreachable probe. */
  asrLoadFailedModel?: string | null;
  /* #3084 N5 — both are already on the wire (server/src/routes/sidecar-health.ts:540, :548);
     the frontend type simply stopped omitting them. `qwenDeviceKey` is the concrete "cuda:N" a
     resident QwenEngine sits on (null when none is resident, or on an older sidecar);
     `devices` is the per-engine device FAMILY, never a card index. */
  qwenDeviceKey?: string | null;
  devices?: { kokoro: string | null; coqui: string | null; qwen: string | null } | null;
  device?: string | null;
}

export interface OllamaHealth {
  status: 'reachable' | 'unreachable';
  url: string;
  models?: string[];
  expectedModel?: string;
  modelPulled?: boolean;
  /* Resident-in-VRAM signal from Ollama's /api/ps probe. The pill needs
     this distinct from `modelPulled` because pulled-but-not-loaded looks
     identical to ready otherwise — and that's the state that caused the
     "Try Again" loop (warm-up succeeded at 2K ctx, analysis reloaded at
     16K ctx mid-request, pill stayed green because pulled never flips). */
  resident?: string[];
  modelResident?: boolean;
  /* Curated install list (pull suggestions + allowlist) from the server's
     single source; the frontend no longer hardcodes a mirror. */
  pullable?: string[];
  error?: string;
}

export interface ModelControlResult {
  status: 'ready' | 'idle' | 'unloaded' | 'error';
  error?: string;
}

export interface WorkspaceInfo {
  root: string;
  booksRoot: string;
  /** `env` when WORKSPACE_DIR is set in server/.env; `default` when the
      built-in `../audiobook-workspace` relative path is in use. Helps the
      Books page distinguish "I configured this" from "I'm using the
      default and didn't know it was inside the repo." */
  source: 'env' | 'default';
}

async function realGetWorkspaceInfo(): Promise<WorkspaceInfo> {
  const res = await fetch('/api/workspace');
  if (!res.ok) throw new Error(`Workspace info fetch failed (${res.status}).`);
  return res.json();
}

/* Shared by every `?e2eXxx=` mock-override seam below (mock mode is
   in-process, so page.route can't intercept) — a single URLSearchParams
   read wrapped in try/catch, falling back to null on a malformed search
   string rather than throwing during a mount. */
function readE2eSearchParam(search: string, param: string): string | null {
  try {
    return new URLSearchParams(search).get(param);
  } catch {
    return null;
  }
}

/* bug #1298 — e2e seam: `?e2eWorkspaceRoot=<path>` forces a realistic (long)
   workspace path so the phone-viewport overflow regression has something to
   actually overflow on — the default `(mock)` placeholder is too short to
   ever trigger a max-width bug. Pure + exported so it's unit-tested
   directly. */
export function readE2eWorkspaceRootOverride(search: string): string | null {
  return readE2eSearchParam(search, 'e2eWorkspaceRoot');
}

async function mockGetWorkspaceInfo(): Promise<WorkspaceInfo> {
  await wait(40);
  /* Marketing capture: show a realistic, configured-looking workspace path
     instead of the `(mock)` placeholder — which also renders amber as an
     unconfigured "default", wrong for a hero shot. Capture-only. */
  if (DEMO_CAPTURE)
    return {
      root: '~/Audiobooks/Castwright',
      booksRoot: '~/Audiobooks/Castwright/books',
      source: 'env',
    };
  const override = readE2eWorkspaceRootOverride(
    typeof window !== 'undefined' ? window.location.search : '',
  );
  if (override) return { root: override, booksRoot: `${override}/books`, source: 'env' };
  return { root: '(mock)', booksRoot: '(mock)/books', source: 'default' };
}

export interface GetWorkspaceChangelogArgs {
  /** Page size — default 50, capped at 200 server-side. Omit on the first
      request unless you specifically want a smaller/larger window. */
  limit?: number;
  /** ISO timestamp cursor. Pass the previous response's `nextCursor` to
      fetch the next page. Omit on the first request. */
  before?: string | null;
}

async function realGetWorkspaceChangelog(
  args: GetWorkspaceChangelogArgs = {},
): Promise<WorkspaceChangeLogResponse> {
  const qs = new URLSearchParams();
  if (args.limit != null) qs.set('limit', String(args.limit));
  if (args.before) qs.set('before', args.before);
  const url = qs.toString() ? `/api/workspace/changelog?${qs}` : '/api/workspace/changelog';
  const res = await fetch(url);
  if (!res.ok)
    throw new Error(
      `Workspace changelog fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function mockGetWorkspaceChangelog(
  _args: GetWorkspaceChangelogArgs = {},
): Promise<WorkspaceChangeLogResponse> {
  /* CHANGE_LOG_EVENTS is intentionally empty (see src/data/change-log.ts).
     The mock stays contract-correct so VITE_USE_MOCKS=true exercises the
     same shape the real server returns; under mocks the Activity view sees
     the empty state, which is exactly what the real server returns for a
     fresh workspace. */
  await wait(60);
  return {
    events: CHANGE_LOG_EVENTS.map((e) => ({
      ...e,
      bookId: 'ns',
      bookTitle: 'Northern Star',
      author: 'Demo Author',
    })),
    nextCursor: null,
    totalCount: 0,
    categoryCounts: { voice: 0, generation: 0, manuscript: 0, cast: 0 },
  };
}

async function realGetSidecarHealth(): Promise<SidecarHealth> {
  /* Two layers can fail here:
     1. The frontend → Node proxy hop (Vite proxy to :8080). A crashed Node
        process surfaces as a fetch-thrown TypeError or a Vite 502/504.
        Tag it `proxy: 'node'` so the UI can say "restart Node," not
        "restart sidecar."
     2. The Node → sidecar hop (Node fetch to :9000). Node returns a JSON
        body with its own status; the daemon reports `proxy: 'sidecar'`
        (or omits the field on older servers, which we backfill). */
  let res: Response;
  try {
    res = await fetch('/api/sidecar/health');
  } catch (e) {
    /* fetch threw — typically TypeError: Failed to fetch when Vite can't
       reach the Node upstream. Distinguishes "Node :8080 down" from
       "sidecar :9000 down." */
    return {
      status: 'unreachable',
      url: '',
      proxy: 'node',
      error: `Node server (:8080) unreachable: ${(e as Error).message}`,
    };
  }
  if (!res.ok) {
    /* Vite proxy returned a 5xx — most commonly because the upstream Node
       process died after start. Same Node-down semantics as the throw
       path; route through the same banner copy. */
    return {
      status: 'unreachable',
      url: '',
      proxy: 'node',
      error: `Node server (:8080) returned HTTP ${res.status}`,
    };
  }
  const body = (await res.json()) as SidecarHealth;
  /* Backfill: older Node servers don't emit `proxy`. Treat any successful
     parse from the Node route as having come from the sidecar layer, so
     the UI's distinguisher logic stays clean. */
  return { ...body, proxy: body.proxy ?? 'sidecar' };
}

/* #6319 — start the Whisper install (only the graphics card library when that
   is all that is missing). A refusal carries the server's own sentence. */
async function realInstallWhisper(): Promise<void> {
  const res = await fetch('/api/whisper/install', { method: 'POST' });
  if (res.ok) return;
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  throw new Error(body?.error ?? `The install could not be started (HTTP ${res.status}).`);
}

/* fs-23 — Model Manager inventory. The Node route does the FS sizing + probe
   folding; the frontend just GETs and renders. */
async function realGetModelInventory(): Promise<ModelInventoryResponse> {
  const res = await fetch('/api/models/inventory');
  if (!res.ok) throw new Error(`Model inventory failed: HTTP ${res.status}`);
  return (await res.json()) as ModelInventoryResponse;
}

/* fs-23 — remove a model's weights. Resolves to a discriminated result so the
   UI can surface the server's guard (loaded / default / fallback / locked)
   without a throw/catch dance. */
async function realRemoveModel(id: string): Promise<ModelRemovalResult> {
  const res = await fetch(`/api/models/${encodeURIComponent(id)}/remove`, { method: 'POST' });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    return {
      ok: false,
      code: body.code as string | undefined,
      error: (body.error as string | undefined) ?? `HTTP ${res.status}`,
      remediation: body.remediation as string | undefined,
    };
  }
  return {
    ok: true,
    id: String(body.id ?? id),
    removed: Boolean(body.removed),
    freedBytes: Number(body.freedBytes ?? 0),
  };
}

/* ── User settings ─────────────────────────────────────────────────────
   Real path round-trips through GET / PUT /api/user/settings. Mock path
   keeps an in-memory copy seeded from the same FRONTEND_ACCOUNT_DEFAULTS
   that mirrors the server's DEFAULT_USER_SETTINGS, so the Account view
   stays consistent under VITE_USE_MOCKS=true. */
const MOCK_USER_SETTINGS: UserSettings = {
  ...FRONTEND_ACCOUNT_DEFAULTS,
  /* Mock resolves to the stored Kokoro default so the broad mock/e2e suite's
     engine assumptions are unchanged; tests exercising the Qwen-default seed
     override this fixture (or getUserSettings) directly. */
  resolvedTtsModelKey: FRONTEND_ACCOUNT_DEFAULTS.defaultTtsModelKey,
  /* #2639 — the resolved address a blank field means: the bundled voice engine
     on its default port. Read-only mirror of the server's GET/PUT response. */
  resolvedSidecarUrl: 'http://127.0.0.1:9000',
  apiKeyStatus: 'unset',
  workspaceRoot: '(mock)/audiobook-workspace',
  workspaceSource: 'default',
  corruptSettingsFile: false,
  analyzerKeepAliveByModel: {},
  analyzerReasoningByEngine: {},
  analyzerExtraParamsByEngine: {},
  analyzerRateLimitsByModel: {},
  analyzerCapabilitiesByModel: {},
  analyzerEndpoints: [],
  analyzerEndpointKeyStatus: {},
  droppedEndpointEntries: [],
};

async function realGetUserSettings(): Promise<UserSettings> {
  const res = await fetch('/api/user/settings');
  if (!res.ok)
    throw new Error(
      `User settings fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realPutUserSettings(patch: UserSettingsPatch): Promise<UserSettings> {
  const res = await fetch('/api/user/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok)
    throw new Error(
      `User settings save failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* Plan 49 — dedicated endpoint for the Gemini API key. Kept off the general
   PUT so a misaddressed payload can't leak the secret into an unrelated
   field. The response is the same shape as GET /api/user/settings — the
   slice swaps it in without a follow-up GET. */
async function realPutGeminiKey(key: string | null): Promise<UserSettings> {
  const res = await fetch('/api/user/settings/gemini-key', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  });
  if (!res.ok)
    throw new Error(
      `Gemini key save failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realGetAnalyzerModels(refresh = false): Promise<AnalyzerCatalog> {
  const res = await fetch(`/api/analyzer/models${refresh ? '?refresh=1' : ''}`);
  if (!res.ok) throw new Error(`Analyzer model list failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

async function realTestAnalyzerModel(body: AnalyzerModelTestRequest): Promise<ModelCapabilityRecord> {
  const res = await fetch('/api/analyzer/models/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(payload.error ?? `Model test failed (${res.status})`);
  }
  return res.json();
}

async function realPreviewAnalyzerEndpointModels(body: AnalyzerEndpointModelsPreviewRequest): Promise<AnalyzerEndpointModelsPreview> {
  const res = await fetch('/api/analyzer/models/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Model preview failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

/* #3084 F5 — analyzer endpoint writes. A refusal keeps its machine code and
   the structured {path, message} issues so the PR 3d form can show each one
   next to the right input, without ever holding a rejected field or key
   value (the server never sends one). */
export class AnalyzerEndpointError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly issues: { path: string[]; message: string }[] = [],
  ) {
    super(message);
    this.name = 'AnalyzerEndpointError';
  }
}

async function analyzerEndpointRequest<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json' } });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      issues?: { path: string[]; message: string }[];
    };
    throw new AnalyzerEndpointError(res.status, body.code ?? 'unknown', body.error ?? res.statusText, body.issues ?? []);
  }
  return res.json() as Promise<T>;
}

const endpointPath = (id: string) => `/api/analyzer/endpoints/${encodeURIComponent(id)}`;

async function realCreateAnalyzerEndpoint(input: AnalyzerEndpointInput): Promise<UserSettings> {
  return analyzerEndpointRequest('/api/analyzer/endpoints', { method: 'POST', body: JSON.stringify(input) });
}
async function realUpdateAnalyzerEndpoint(id: string, input: AnalyzerEndpointInput): Promise<UserSettings> {
  return analyzerEndpointRequest(endpointPath(id), { method: 'PUT', body: JSON.stringify(input) });
}
async function realDeleteAnalyzerEndpoint(id: string): Promise<UserSettings> {
  return analyzerEndpointRequest(endpointPath(id), { method: 'DELETE' });
}
async function realPutAnalyzerEndpointKey(id: string, key: string | null): Promise<UserSettings> {
  return analyzerEndpointRequest(`${endpointPath(id)}/key`, { method: 'PUT', body: JSON.stringify({ key }) });
}

/* #3084 — Detect talks to a user-run server through the Castwright server. It
   is a local-machine surface with NO mock counterpart (CLAUDE.md "Mocks behind
   VITE_USE_MOCKS"), so it is not on the `real`/`mock` objects: `api` is their
   union and could not expose a member only one of them has. */
export async function detectAnalyzerEndpointContext(
  body: AnalyzerEndpointDetectRequest,
): Promise<AnalyzerEndpointDetectResult> {
  return analyzerEndpointRequest('/api/analyzer/endpoints/detect-context', { method: 'POST', body: JSON.stringify(body) });
}

/* fs-1 — in-app upgrade + app-info endpoints. */
async function realGetAppInfo(): Promise<AppInfo> {
  const res = await fetch('/api/info');
  if (!res.ok)
    throw new Error(
      `App info fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}
/* "Is a newer release available?" check for the Application updates card.
   FAIL-OPEN: any non-2xx or network error resolves to reachable:false (the
   server already fails open for the private-repo/offline case; this guards the
   client leg too). Never throws — the card degrades to the running version. */
async function realGetUpdateStatus(): Promise<UpdateStatus> {
  try {
    const res = await fetch('/api/updates/latest');
    if (!res.ok)
      return {
        reachable: false,
        currentVersion: '',
        latestVersion: null,
        updateAvailable: false,
        url: null,
      };
    return res.json();
  } catch {
    return {
      reachable: false,
      currentVersion: '',
      latestVersion: null,
      updateAvailable: false,
      url: null,
    };
  }
}
/* Interim — HEAD-probe GET /api/companion/apk to learn whether a packaged
   Android APK has been dropped at the server's resolved location. A 404 (or any
   network error) means "no APK"; a 200 carries the byte size via Content-Length.
   Never throws — the banner just hides its download button when unavailable. */
async function realCheckCompanionApk(): Promise<CompanionApkAvailability> {
  try {
    const res = await fetch('/api/companion/apk', { method: 'HEAD' });
    if (!res.ok) return { available: false, sizeBytes: null };
    const len = res.headers.get('Content-Length');
    return { available: true, sizeBytes: len ? Number(len) : null };
  } catch {
    return { available: false, sizeBytes: null };
  }
}
async function realDismissWhatsNew(): Promise<{ ok: boolean; corruptSettingsFile?: boolean }> {
  const res = await fetch('/api/info/dismiss-whats-new', { method: 'POST' });
  if (!res.ok)
    throw new Error(
      `Dismiss what's-new failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  /* Any 2xx IS a successful dismiss. The body carries the settings-corruption
     flag (DismissWhatsNewResponse), but a 204 or a body-stripping intermediary
     must not turn a server-side success into a thrown error — before #3195
     this call never read the body at all, so a parse failure is a failure
     mode this PR introduced and must absorb (#3195 Q1). */
  const body = (await res.json().catch(() => null)) as { corruptSettingsFile?: unknown } | null;
  return {
    ok: true,
    corruptSettingsFile: typeof body?.corruptSettingsFile === 'boolean' ? body.corruptSettingsFile : undefined,
  };
}
async function realUpgradeStage(file: File): Promise<UpgradeStageResult> {
  const form = new FormData();
  form.append('zip', file, file.name);
  const res = await fetch('/api/upgrade/stage', { method: 'POST', body: form });
  if (!res.ok)
    throw new Error(
      `Upgrade staging failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}
async function realUpgradeApply(): Promise<void> {
  const res = await fetch('/api/upgrade/apply', { method: 'POST' });
  if (!res.ok)
    throw new Error(
      `Upgrade apply failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
}
async function realUpgradeAbort(): Promise<void> {
  const res = await fetch('/api/upgrade/abort', { method: 'POST' });
  if (!res.ok)
    throw new Error(
      `Upgrade abort failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
}
async function realUpgradeState(): Promise<UpgradeStatePayload> {
  const res = await fetch('/api/upgrade/state');
  if (!res.ok)
    throw new Error(
      `Upgrade state failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* fs-1 — mock upgrade surface. The mock is "always up to date" (showWhatsNew
   off, no newer release to stage) so the mock-mode app never offers a phantom
   upgrade; the e2e drives these via page.route stubs instead. Version fields
   derive from the build (package.json via __APP_VERSION__) and the notes are
   the real RELEASE_NOTES.md, so mock chrome never drifts from the release.
   Pure factory, exported so the derivation is unit-tested directly. */
export function buildMockAppInfo(releaseNotes: string): AppInfo {
  return {
    appVersion: buildInfo.version,
    sidecarVersion: buildInfo.version,
    schemas: { state: 1, cast: 1, manuscriptEdits: 1, revisions: 1, listenProgress: 1, voices: 1 },
    lastSeenAppVersion: buildInfo.version,
    showWhatsNew: false,
    releaseNotes,
    /* e2e-only: see mockGetSetupReadiness's container hatch. */
    container: globalThis.sessionStorage?.getItem('mock-container') === 'true',
    plainFolder: false,
    hardware: { platform: 'win32', arch: 'x64', appleSilicon: false, label: 'Windows (x64)' },
    devices: { kokoro: 'cuda', coqui: 'cuda', qwen: 'cuda' },
    devicesState: 'ready',
    /* e2e-only, like the container hatch above (#6170). */
    kokoroCpuReason:
      (globalThis.sessionStorage?.getItem('mock-kokoro-cpu-reason') as AppInfo['kokoroCpuReason']) ??
      null,
    activeEngine: 'kokoro',
    updateAvailable: false,
    latestVersion: null,
  };
}

/* Between cuts, RELEASE_NOTES.md tops with the NEXT version's in-progress
   section (CONTRIBUTING.md "Release notes" bootstrap) while package.json still
   carries the released version — serving that verbatim would head the
   What's-new banner "What's new in v<released>" over unreleased bullets. Keep
   from the first section whose OWN version (first semver in the heading, the
   same rule parseReleaseNotes uses) is at or below the running version — not a
   substring match, which an in-progress heading that merely mentions the
   shipped version ("1.13.0 — follow-ups to 1.12.2") would defeat. No such
   section (e.g. Vitest's 0.0.0-dev sentinel, or a bare document) serves the
   document unchanged. Pure + exported so it's unit-tested directly. */
export function trimUnreleasedReleaseNotes(md: string, version: string): string {
  const toTuple = (v: string | null): number[] | null => {
    if (v == null) return null;
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(v);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const running = toTuple(version);
  if (!running) return md;
  const atOrBelowRunning = (v: number[]) =>
    v[0] !== running[0] ? v[0] < running[0] : v[1] !== running[1] ? v[1] < running[1] : v[2] <= running[2];
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex((l) => {
    /* H1 only, deliberately narrower than parseReleaseNotes' h1/h2 grammar:
       release sections in this repo's RELEASE_NOTES.md are always H1, and an
       H2 like "## Upgrading from 1.11.0" INSIDE an unreleased section must
       never become the cut point (it would serve unreleased bullets under a
       nonsense heading). Version extraction itself is shared via
       firstVersionIn so the two parsers can't drift on that rule. */
    const heading = /^#\s+(.*)$/.exec(l.trim());
    if (!heading) return false;
    const v = toTuple(firstVersionIn(heading[1]));
    return v != null && atOrBelowRunning(v);
  });
  return start >= 0 ? lines.slice(start).join('\n') : md;
}

/* The real bundled RELEASE_NOTES.md, loaded lazily via dynamic import so the
   (growing, ~40 KB) document lands in a mock-only chunk instead of the real
   production bundle — a static `?raw` import evaluated at module scope would
   defeat the USE_MOCKS tree-shake. Exported for the unit test that pins
   "serves the real notes, not a frozen fixture". */
export async function loadMockReleaseNotes(): Promise<string> {
  const md = (await import('../../RELEASE_NOTES.md?raw')).default;
  return trimUnreleasedReleaseNotes(md, buildInfo.version);
}

let mockAppInfo: AppInfo | null = null;
async function mockAppInfoState(): Promise<AppInfo> {
  if (mockAppInfo) return mockAppInfo;
  try {
    return (mockAppInfo = buildMockAppInfo(await loadMockReleaseNotes()));
  } catch {
    /* A transiently failed chunk load (dev-server restart, redeploy
       invalidating the hashed chunk) degrades to a stub WITHOUT memoizing it,
       so the mock /api/info path (version pill, Account, the strict
       pinokio-install-ready capture scene) never rejects AND the next call
       retries the real document instead of serving the stub forever. */
    return buildMockAppInfo(`# Castwright ${buildInfo.version}\n`);
  }
}
/* Test seam — clears the memoized app info AND the dismiss latch below, so
   unit tests exercising the seam/dismiss round-trip stay order-independent
   (same pattern as _resetMockListenStats). */
export function _resetMockAppInfo(): void {
  mockAppInfo = null;
  demoWhatsNewDismissed = false;
}
/* fe-27 — e2e seam: `?e2eUpdate=<version>` forces an "update available" mock so
   the Playwright notifier spec has a deterministic trigger (mock mode is
   in-process, so page.route can't intercept). Pure + exported so it's unit-
   tested directly (no `api` indirection / window stub). */
export function readE2eUpdateOverride(search: string): {
  updateAvailable: boolean;
  latestVersion: string | null;
} {
  try {
    const v = new URLSearchParams(search).get('e2eUpdate');
    if (v) return { updateAvailable: true, latestVersion: v };
  } catch {
    /* swallow — fall through to defaults */
  }
  return { updateAvailable: false, latestVersion: null };
}

/* Marketing-capture seam: `?demoWhatsNew=1` forces the What's-new banner on in
   mock mode (the mock default keeps showWhatsNew off — see buildMockAppInfo)
   so the pinokio-install-ready scene can pose the freshly-updated state. Pure +
   exported so it's unit-tested directly, mirroring readE2eUpdateOverride. */
export function readDemoWhatsNewOverride(search: string): boolean {
  return readE2eSearchParam(search, 'demoWhatsNew') === '1';
}
/* Dismiss must still work while the seam param sits in the URL (a live demo
   clicking the banner's Dismiss), so the override is latched off separately
   rather than OR-ing itself back in on the post-dismiss refetch. */
let demoWhatsNewDismissed = false;

/* Exported (with mockDismissWhatsNew and _resetMockAppInfo) so the seam →
   dismiss → refetch round-trip is unit-tested directly. */
export async function mockGetAppInfo(): Promise<AppInfo> {
  await wait(40);
  const state = await mockAppInfoState();
  const search = typeof window !== 'undefined' ? window.location.search : '';
  const ov = readE2eUpdateOverride(search);
  return {
    ...state,
    showWhatsNew:
      state.showWhatsNew || (readDemoWhatsNewOverride(search) && !demoWhatsNewDismissed),
    updateAvailable: ov.updateAvailable,
    latestVersion: ov.latestVersion,
  };
}
/* Mock has no release source — report "up to date" on the running version so the
   card renders its steady state under VITE_USE_MOCKS=true. */
async function mockGetUpdateStatus(): Promise<UpdateStatus> {
  await wait(20);
  /* appVersion is buildInfo.version by construction — read it directly rather
     than paying the lazy release-notes chunk load for a version string. */
  return {
    reachable: true,
    currentVersion: buildInfo.version,
    latestVersion: buildInfo.version,
    updateAvailable: false,
    url: null,
  };
}
/* Mock has no real server to host an APK, so the companion download is always
   "unavailable" in mock/dev — the banner stays in its store-only state. */
async function mockCheckCompanionApk(): Promise<CompanionApkAvailability> {
  await wait(20);
  return { available: false, sizeBytes: null };
}
export async function mockDismissWhatsNew(): Promise<{ ok: boolean; corruptSettingsFile: boolean }> {
  await wait(20);
  /* The latch alone carries the dismiss: buildMockAppInfo hardcodes
     showWhatsNew:false, so there is no state write to make. */
  demoWhatsNewDismissed = true;
  return { ok: true, corruptSettingsFile: false };
}
/* Next minor above the running version, so the staged mock candidate stays a
   genuine upgrade over the version-tracking chrome (was frozen at
   1.6.0 → 1.7.0, which read as a downgrade next to a v1.12.x version pill).
   Pure + exported so it's unit-tested directly. */
export function nextMinorVersion(version: string): string {
  const m = /^(\d+)\.(\d+)\./.exec(version);
  return m ? `${m[1]}.${Number(m[2]) + 1}.0` : `${version}-next`;
}
async function mockUpgradeStage(_file: File): Promise<UpgradeStageResult> {
  await wait(50);
  return {
    candidateVersion: nextMinorVersion(buildInfo.version),
    runningVersion: buildInfo.version,
    reqHash: 'mock',
    requiresPipInstall: false,
    isDowngrade: false,
  };
}
async function mockUpgradeApply(): Promise<void> {
  await wait(30);
}
async function mockUpgradeAbort(): Promise<void> {
  await wait(20);
}
async function mockUpgradeState(): Promise<UpgradeStatePayload> {
  await wait(20);
  return { phase: 'idle', busy: false };
}

/* #5127 — the mock's answer for what a null defaultAnalysisModel resolves to; openai has none.
   It does not follow a mock config override. */
const MOCK_AUTOMATIC_ANALYSIS_MODEL: Partial<Record<UserSettings['analysisEngine'], string>> = {
  local: 'qwen3.5:4b',
  gemini: 'gemini-3.5-flash-lite',
};

/* #6222 — the mock's personaWriter for the Automatic setting: Gemini with a key, else the saved
   default analysis model. Like the map above, it does not follow a mock config override. */
function mockPersonaWriter(): NonNullable<UserSettings['personaWriter']> {
  const { apiKeyStatus, analysisEngine, defaultAnalysisModel, analyzerEndpoints } = MOCK_USER_SETTINGS;
  const writer = (engine: string | null, label: string | null) => ({
    engine,
    label,
    problem:
      engine === null
        ? 'No model is set up to write voice descriptions. Add a Gemini key or choose a default analysis model in Model Manager.'
        : null,
    choice: 'automatic' as const,
    lockedByEnv: false,
    sendsChapterTextOnFallback: apiKeyStatus === 'set' && analysisEngine !== 'gemini',
  });
  if (apiKeyStatus === 'set') return writer('gemini', 'Gemini');
  if (analysisEngine === 'local') {
    return writer('local', `Ollama, ${defaultAnalysisModel ?? MOCK_AUTOMATIC_ANALYSIS_MODEL.local}`);
  }
  const match = analysisEngine === 'openai' ? /^openai:([^:]+)::(.+)$/.exec(defaultAnalysisModel ?? '') : null;
  const endpoint = match && (analyzerEndpoints ?? []).find((e) => e.id === match[1]);
  return match && endpoint ? writer(match[0], `${endpoint.name}, ${match[2]}`) : writer(null, null);
}

/** A copy of the mock settings as the server would answer: automaticAnalysisModel is computed from
    the stored engine at read time, and the key is absent where that engine has none. personaWriter
    is computed the same way. */
function mockSettingsResponse(): UserSettings {
  const { automaticAnalysisModel: _stale, ...stored } = MOCK_USER_SETTINGS;
  const automatic = MOCK_AUTOMATIC_ANALYSIS_MODEL[stored.analysisEngine];
  const answer = { ...stored, personaWriter: mockPersonaWriter() };
  return automatic ? { ...answer, automaticAnalysisModel: automatic } : answer;
}

async function mockGetUserSettings(): Promise<UserSettings> {
  await wait(50);
  /* #3084 P31 e2e — a one-shot seed of dropped endpoint entries, consumed on the first settings
     read so mockAcknowledgeDroppedEndpointEntries can remove them afterwards. */
  const seededDrops = (globalThis as { __SEED_DROPPED_ENDPOINT_ENTRIES__?: UserSettings['droppedEndpointEntries'] })
    .__SEED_DROPPED_ENDPOINT_ENTRIES__;
  if (seededDrops) {
    (MOCK_USER_SETTINGS as { droppedEndpointEntries: UserSettings['droppedEndpointEntries'] }).droppedEndpointEntries = seededDrops;
    delete (globalThis as { __SEED_DROPPED_ENDPOINT_ENTRIES__?: unknown }).__SEED_DROPPED_ENDPOINT_ENTRIES__;
  }
  return mockSettingsResponse();
}

/* Plan 79 — write-probe for the sync-folder Test button. Mock pretends
   any non-empty path is writable so the modal UI can be exercised in
   mock mode without a real disk. Empty / whitespace-only paths report
   ENOENT so the failure branch is reachable too. */
export interface SyncFolderProbeResult {
  ok: boolean;
  code?: string;
  message?: string;
}
async function mockTestSyncFolderPath(path: string): Promise<SyncFolderProbeResult> {
  await wait(120);
  if (!path || path.trim().length === 0) {
    return { ok: false, code: 'ENOENT', message: 'No path supplied.' };
  }
  return { ok: true };
}

async function realTestSyncFolderPath(path: string): Promise<SyncFolderProbeResult> {
  const res = await fetch('/api/user/settings/sync-folder/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  if (!res.ok)
    throw new Error(
      `Sync folder probe failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

export async function mockPutGeminiKey(key: string | null): Promise<UserSettings> {
  await wait(50);
  /* apiKeyStatus is marked readonly in the generated type, but the mock
     needs to flip it from save to save. Rebuild the cached fixture via a
     fresh object literal — the next mockGetUserSettings clones from this
     reseeded value. */
  const next: UserSettings = {
    ...MOCK_USER_SETTINGS,
    apiKeyStatus: key && key.trim().length > 0 ? 'set' : 'unset',
  };
  Object.assign(MOCK_USER_SETTINGS, next);
  return mockSettingsResponse();
}

/* #3141 step 2 — ollamaUrl and the three analyzer-phase fields moved to
   Advanced Settings (configOverrides); the real PUT rejects them with 400
   (server/src/routes/user-settings.ts RETIRED_ANALYZER_FIELDS). Mirrored
   here so a mis-migrated caller fails the same way under
   VITE_USE_MOCKS=true as it would against the real server. */
const RETIRED_ANALYZER_FIELDS = [
  'ollamaUrl',
  'analyzerPhase0Model',
  'analyzerPhase1Model',
  'analyzerPhase1MinLagChapters',
] as const;

/* #3084 PR 5a — mirrors the server's PUT judgement of analyzerReasoningByEngine (routes/user-settings.ts
   + workspace/analyzer-request-controls.ts analyzerRequestControlsPatchSchemaFor): only entries this save
   changes are judged (N6); Ollama keys are written normalised (N7); a named Ollama level needs that
   model's own accepted Test record (P18); a Gemini level must be one the model offers. Paths and messages
   are the server's. Deliberate subset, unobservable in mock mode: the mock ignores a record's server-URL
   binding (mockTestAnalyzerModel always writes for the mock server), and its Gemini table holds only the
   mock catalog's one Gemini id; any other Gemini id offers model-default only, as the server does for an
   id its table lacks. */
type MockReasoningLevel = ApiComponents['schemas']['ReasoningLevel'];
const MOCK_OLLAMA_BASE_LEVELS: readonly MockReasoningLevel[] = ['model-default', 'off', 'on'];
const MOCK_OLLAMA_NAMED_LEVELS = ['low', 'medium', 'high'] as const;
const MOCK_GEMINI_LEVELS: Record<string, readonly MockReasoningLevel[]> = {
  'gemini-3.5-flash-lite': ['model-default', 'minimal', 'low', 'medium', 'high'],
};
const mockNormalizeTag = (tag: string): string => (tag.endsWith(':latest') ? tag.slice(0, -':latest'.length) : tag);

/** The levels the server's catalog would offer this Ollama model: the base levels, plus each named level
    the model's own Test record accepted (either tag form, N7). Also used by mockGetAnalyzerModels (5.2b). */
function mockOllamaOffered(model: string, records: UserSettings['analyzerCapabilitiesByModel'] | undefined): readonly MockReasoningLevel[] {
  const key = mockNormalizeTag(model);
  const record = records?.[key] ?? Object.entries(records ?? {}).find(([saved]) => mockNormalizeTag(saved) === key)?.[1];
  const named = MOCK_OLLAMA_NAMED_LEVELS.filter((level) => record?.control.ok === true && record.reasoning[level] === 'accepted');
  return [...MOCK_OLLAMA_BASE_LEVELS, ...named];
}

function mockReasoningIssues(next: NonNullable<UserSettingsPatch['analyzerReasoningByEngine']>): { path: string[]; message: string }[] {
  const stored = MOCK_USER_SETTINGS.analyzerReasoningByEngine ?? {};
  const issues: { path: string[]; message: string }[] = [];
  const writable: readonly string[] = [...MOCK_OLLAMA_BASE_LEVELS, ...MOCK_OLLAMA_NAMED_LEVELS];
  for (const [model, level] of Object.entries(next.ollama ?? {})) {
    const path = ['analyzerReasoningByEngine', 'ollama', model];
    const before = Object.entries(stored.ollama ?? {}).find(([saved]) => mockNormalizeTag(saved) === mockNormalizeTag(model))?.[1];
    if (before === level) continue; // N6 — an unchanged entry is saved back as it was
    if (engineForModelId(model) === 'openai') {
      issues.push({ path, message: `Ollama reasoning map key "${model}" is an endpoint model id; endpoints carry their own Reasoning setting.` });
    } else if (!writable.includes(level)) {
      issues.push({ path, message: `Ollama reasoning "${level}" for ${model} is not an Ollama level (${writable.join(', ')}).` });
    } else {
      const offered = mockOllamaOffered(model, MOCK_USER_SETTINGS.analyzerCapabilitiesByModel);
      if (!(offered as readonly string[]).includes(level)) {
        issues.push({ path, message: `Ollama reasoning "${level}" for ${model} needs a Test of that model that accepted it (offered now: ${offered.join(', ')}).` });
      }
    }
  }
  for (const [model, level] of Object.entries(next.gemini ?? {})) {
    const path = ['analyzerReasoningByEngine', 'gemini', model];
    if (stored.gemini?.[model] === level) continue; // N6
    if (engineForModelId(model) !== 'gemini') {
      issues.push({ path, message: `Gemini reasoning map key "${model}" is not a Gemini model id.` });
      continue;
    }
    const offered = MOCK_GEMINI_LEVELS[model] ?? ['model-default'];
    if (!(offered as readonly string[]).includes(level)) {
      issues.push({ path, message: `Gemini reasoning "${level}" is not available for ${model} (offered: ${offered.join(', ')}).` });
    }
  }
  return issues;
}

async function mockPutUserSettings(patch: UserSettingsPatch): Promise<UserSettings> {
  await wait(50);
  /* #3084 P23 — mirrors the server's refusal of an endpoint id in the one
     surviving ENDPOINT_ID_REFUSED_KNOBS entry (server/src/workspace/user-settings.ts
     endpointModelIdRefusals), which runs BEFORE writeUserSettings. PR 3d lifted the
     refusal of defaultAnalysisModel and the two phase-model knobs. */
  const ENDPOINT_ID_REFUSED_KNOBS = ['analyzer.ollama.model'] as const;
  const incomingOverrides = (patch as Record<string, unknown>).configOverrides as Record<string, unknown> | undefined;
  if (incomingOverrides && typeof incomingOverrides === 'object') {
    for (const knob of ENDPOINT_ID_REFUSED_KNOBS) {
      const value = incomingOverrides[knob];
      if (typeof value === 'string' && engineForModelId(value.trim()) === 'openai') {
        throw new Error(
          `User settings save failed (400): ${JSON.stringify({
            error: 'Invalid user settings.',
            issues: [{ path: ['configOverrides', knob], message: 'An OpenAI-compatible endpoint model cannot be used here: this setting is the Ollama model tag.' }],
          })}`,
        );
      }
    }
    /* #3084 P30 — mirrors the server's fallbackTargetSaveError (analyzer/fallback-target.ts) for a CHANGED
       analyzer.fallback.target: gemini needs a saved key, an endpoint target needs a saved endpoint. An
       unchanged value always saves. Messages are the server's, verbatim. */
    const fallbackTarget = incomingOverrides['analyzer.fallback.target'];
    const storedOverrides = (MOCK_USER_SETTINGS as { configOverrides?: Record<string, unknown> }).configOverrides ?? {};
    if (typeof fallbackTarget === 'string' && fallbackTarget.trim() !== storedOverrides['analyzer.fallback.target']) {
      const target = fallbackTarget.trim();
      const parsed = parseEndpointModelId(target);
      let message: string | null = null;
      if (target === 'gemini' && MOCK_USER_SETTINGS.apiKeyStatus !== 'set') {
        message = 'analyzer.fallback.target: gemini needs a Gemini API key. Add one in Model Manager → Server configuration, or pick another target.';
      } else if (parsed && !(MOCK_USER_SETTINGS.analyzerEndpoints ?? []).some((e) => e.id === parsed.endpointId)) {
        message = `analyzer.fallback.target: no analyzer endpoint "${parsed.endpointId}" is saved. Add it in Model Manager → Analyzer endpoints, or pick another target.`;
      }
      if (message) {
        throw new Error(
          `User settings save failed (400): ${JSON.stringify({
            error: 'Invalid user settings.',
            issues: [{ path: ['configOverrides', 'analyzer.fallback.target'], message }],
          })}`,
        );
      }
    }
  }
  const offending = RETIRED_ANALYZER_FIELDS.filter(
    (field) => field in (patch as Record<string, unknown>),
  );
  if (offending.length > 0) {
    throw new Error(
      `User settings save failed (400): ${offending.join(', ')} ${
        offending.length > 1 ? 'are' : 'is'
      } managed in Advanced Settings and cannot be set here.`,
    );
  }
  /* #3084 PR 5a — the server's 400 + issues body, as the endpoint-id refusal above formats it. */
  if (patch.analyzerReasoningByEngine) {
    const issues = mockReasoningIssues(patch.analyzerReasoningByEngine);
    if (issues.length > 0) {
      throw new Error(`User settings save failed (400): ${JSON.stringify({ error: 'Invalid user settings.', issues })}`);
    }
  }
  /* #5127 — a custom endpoint engine has no automatic model, so a save that touches the engine or
     the model must not leave openai with none. */
  if (patch.analysisEngine !== undefined || patch.defaultAnalysisModel !== undefined) {
    const engine = patch.analysisEngine ?? MOCK_USER_SETTINGS.analysisEngine;
    const model =
      patch.defaultAnalysisModel !== undefined
        ? patch.defaultAnalysisModel
        : MOCK_USER_SETTINGS.defaultAnalysisModel;
    if (engine === 'openai' && model === null) {
      throw new Error(
        `User settings save failed (400): ${JSON.stringify({
          error: 'Invalid user settings.',
          issues: [{ path: ['defaultAnalysisModel'], message: 'Automatic is not available for the OpenAI-compatible engine. Pick an endpoint model.' }],
        })}`,
      );
    }
  }
  /* Strip read-only fields a misbehaving caller might submit so the mock
     path enforces the same invariant as the server. */
  const {
    displayName,
    analysisEngine,
    defaultAnalysisModel,
    defaultTtsEngine,
    defaultTtsModelKey,
    sidecarUrl,
    workspaceDirOverride,
    exportSyncFolder,
    dualModelEnabled,
    analyzerKeepAliveByModel,
    analyzerRateLimitsByModel,
    analyzerReasoningByEngine,
    analyzerExtraParamsByEngine,
  } = patch;
  Object.assign(
    MOCK_USER_SETTINGS,
    Object.fromEntries(
      Object.entries({
        displayName,
        analysisEngine,
        defaultAnalysisModel,
        defaultTtsEngine,
        defaultTtsModelKey,
        /* #2639 reserved spelling (plan 299, decision A) — the exact factory
           string is stored with a trailing slash so an older build's rewrite
           reads as "not chosen", matching the server's writeUserSettings. */
        sidecarUrl: sidecarUrl === 'http://localhost:9000' ? 'http://localhost:9000/' : sidecarUrl,
        workspaceDirOverride,
        exportSyncFolder,
        dualModelEnabled,
        analyzerKeepAliveByModel,
        analyzerRateLimitsByModel,
        /* N7 — Ollama keys are stored normalised. */
        analyzerReasoningByEngine: analyzerReasoningByEngine && {
          ...analyzerReasoningByEngine,
          ...(analyzerReasoningByEngine.ollama
            ? { ollama: Object.fromEntries(Object.entries(analyzerReasoningByEngine.ollama).map(([m, l]) => [mockNormalizeTag(m), l])) }
            : {}),
        },
        /* 5b-D9 — passed through unjudged: protected keys are refused by the server only. */
        analyzerExtraParamsByEngine,
      }).filter(([, v]) => v !== undefined),
    ),
  );
  /* #3084 P23 — mirror the server's configOverrides persistence. writeUserSettings
     merges only the TOP-LEVEL keys the caller sent (see its own comment); a sent
     `configOverrides` key REPLACES the whole stored map wholesale, it does not
     deep-merge into the existing one. The frontend UserSettings type doesn't
     surface configOverrides (it's server-only, behind the retired resolver
     fields), so the mock persists it via a type assertion. */
  const patchRecord = patch as Record<string, unknown>;
  if (patchRecord.configOverrides && typeof patchRecord.configOverrides === 'object') {
    (MOCK_USER_SETTINGS as Record<string, unknown>).configOverrides = patchRecord.configOverrides;
  }
  return mockSettingsResponse();
}

/* #3084 — mock analyzer endpoints. Mirrors the server's defaults and refusals
   (server/src/workspace/analyzer-endpoints.ts) for mock-mode e2e. Keys are not
   stored — only the origin they were bound to, which is all the status needs. */
const mockEndpointKeyOrigins: Record<string, string> = {};
const MOCK_ENDPOINT_ID = /^[a-z0-9-]{1,40}$/;
const MOCK_LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function mockOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/* #3084 PR 5a — the server's endpoint control-style levels (reasoning.ts levelsForReasoningStyle;
   fixture server/src/analyzer/__fixtures__/reasoning-style-levels.json). */
const MOCK_STYLE_LEVELS: Record<'reasoning_effort' | 'enable_thinking' | 'not_controllable', readonly MockReasoningLevel[]> = {
  reasoning_effort: ['model-default', 'none', 'minimal', 'low', 'medium', 'high'],
  enable_thinking: ['model-default', 'off', 'on'],
  not_controllable: ['model-default'],
};

function mockEndpointFromInput(input: AnalyzerEndpointInput, stored?: AnalyzerEndpoint): AnalyzerEndpoint {
  /* #3084 F5 — {path, message}, never the rejected value (mirrors the server). */
  const problems: { path: string[]; message: string }[] = [];
  if (!MOCK_ENDPOINT_ID.test(input.id ?? '')) problems.push({ path: ['id'], message: 'must match ^[a-z0-9-]{1,40}$' });
  if (!input.name?.trim()) problems.push({ path: ['name'], message: 'required' });
  const baseOrigin = mockOrigin(input.baseUrl ?? '');
  if (!baseOrigin) problems.push({ path: ['baseUrl'], message: 'must be a URL' });
  if (typeof input.contextTokens !== 'number' || input.contextTokens < 512) {
    problems.push({ path: ['contextTokens'], message: 'required, at least 512' });
  }
  if (problems.length > 0) throw new AnalyzerEndpointError(400, 'invalid', 'Invalid analyzer endpoint.', problems);
  /* #3084 — mirrors the server's parseEndpointInput level rule (PR 5a). A payload is accepted as sent:
     protected keys are refused by the server only (5b-D9). */
  const controlProblems: { path: string[]; message: string }[] = [];
  const style = input.reasoningStyle ?? 'not_controllable';
  const level = input.reasoning ?? 'model-default';
  /* A7, as the server — judge the level only when this save changes it or the style that decides it. */
  const levelChanged = !stored || stored.reasoning !== level || (stored.reasoningStyle ?? 'not_controllable') !== style;
  if (levelChanged && !(MOCK_STYLE_LEVELS[style] as readonly string[]).includes(level)) {
    controlProblems.push({
      path: ['reasoning'],
      message: `Reasoning "${level}" is not offered by the ${style} control style (offered: ${MOCK_STYLE_LEVELS[style].join(', ')}).`,
    });
  }
  /* #4980, as the server: a new or changed Base URL that ends in the route itself is refused. */
  const wrongRoute = stored && stored.baseUrl === input.baseUrl ? undefined : wrongRouteSuffix(input.baseUrl);
  if (wrongRoute) {
    controlProblems.push({ path: ['baseUrl'], message: `Base URL should stop before ${wrongRoute}, e.g. http://127.0.0.1:8080/v1.` });
  }
  if (controlProblems.length > 0) throw new AnalyzerEndpointError(400, 'invalid', 'Invalid analyzer endpoint.', controlProblems);
  if (input.unloadUrl && mockOrigin(input.unloadUrl) !== baseOrigin) {
    /* F5 no-echo — names the field, never either URL. */
    throw new AnalyzerEndpointError(400, 'unload-off-origin', 'The unload URL must be on the same scheme, host and port as the base URL.', [
      { path: ['unloadUrl'], message: 'must be on the same scheme, host and port as baseUrl' },
    ]);
  }
  return {
    ...input,
    name: input.name.trim(),
    gpu: input.gpu ?? (MOCK_LOOPBACK.has(new URL(input.baseUrl).hostname) ? 'any' : 'none'),
    concurrency: input.concurrency ?? 1,
    requestCeilingMs: input.requestCeilingMs ?? 1_800_000,
    structuredOutput: input.structuredOutput ?? 'schema',
    reasoningStyle: input.reasoningStyle ?? 'not_controllable',
    reasoning: input.reasoning ?? 'model-default',
    maxOutputTokens: input.maxOutputTokens ?? 0,
  };
}

function mockSettingsWithEndpoints(endpoints: AnalyzerEndpoint[]): UserSettings {
  const status = Object.fromEntries(
    endpoints.map((e) => {
      const origin = mockEndpointKeyOrigins[e.id];
      return [e.id, !origin ? 'unset' : origin === mockOrigin(e.baseUrl) ? 'set' : 'origin-mismatch'] as const;
    }),
  );
  Object.assign(MOCK_USER_SETTINGS, { analyzerEndpoints: endpoints, analyzerEndpointKeyStatus: status });
  return mockSettingsResponse();
}

const mockEndpoints = () => MOCK_USER_SETTINGS.analyzerEndpoints ?? [];

function mockEndpointOrThrow(id: string): AnalyzerEndpoint {
  const found = mockEndpoints().find((e) => e.id === id);
  if (!found) throw new AnalyzerEndpointError(404, 'not-found', `No analyzer endpoint with id "${id}".`);
  return found;
}

async function mockCreateAnalyzerEndpoint(input: AnalyzerEndpointInput): Promise<UserSettings> {
  await wait(50);
  const ep = mockEndpointFromInput(input);
  if (mockEndpoints().some((e) => e.id === ep.id)) {
    throw new AnalyzerEndpointError(409, 'duplicate-id', `An analyzer endpoint with id "${ep.id}" already exists.`);
  }
  return mockSettingsWithEndpoints([...mockEndpoints(), ep]);
}

async function mockUpdateAnalyzerEndpoint(id: string, input: AnalyzerEndpointInput): Promise<UserSettings> {
  await wait(50);
  const stored = mockEndpointOrThrow(id);
  if (input.id !== id) throw new AnalyzerEndpointError(400, 'invalid', 'An endpoint id cannot be changed.');
  const ep = mockEndpointFromInput(input, stored);
  return mockSettingsWithEndpoints(mockEndpoints().map((e) => (e.id === id ? ep : e)));
}

async function mockDeleteAnalyzerEndpoint(id: string): Promise<UserSettings> {
  await wait(50);
  mockEndpointOrThrow(id);
  /* The server's references, labels and grammar (findEndpointReferences in
     server/src/workspace/analyzer-endpoints.ts): the model-id account field
     (defaultAnalysisModel — the phase models are config overrides only, #3084
     A5), then the four model-id overrides. `configOverrides` is server-side
     only in OpenAPI, so the mock reads it structurally. */
  const names = (v: unknown) => typeof v === 'string' && parseEndpointModelId(v.trim())?.endpointId === id;
  const overrides = (MOCK_USER_SETTINGS as { configOverrides?: Record<string, unknown> }).configOverrides ?? {};
  const refs = [
    ...(['defaultAnalysisModel'] as const)
      .filter((f) => names(MOCK_USER_SETTINGS[f]))
      .map((f) => `Account setting "${f}"`),
    ...(['analyzer.phase0.model', 'analyzer.phase1.model', 'analyzer.personaGeneration.engine', 'analyzer.fallback.target'] as const)
      .filter((k) => names(overrides[k]))
      .map((k) => `Advanced setting "${k}"`),
  ];
  if (refs.length > 0) {
    throw new AnalyzerEndpointError(
      409,
      'referenced',
      `Analyzer endpoint "${id}" is still used by ${refs.length} saved setting(s).`,
      refs.map((r) => ({ path: [], message: r })),
    );
  }
  delete mockEndpointKeyOrigins[id];
  return mockSettingsWithEndpoints(mockEndpoints().filter((e) => e.id !== id));
}

/* #3084 P22 — the server's applyKey rule and text (server/src/workspace/analyzer-endpoints.ts). */
const MOCK_ENDPOINT_KEY_CONTROL_CHARACTER_RULE =
  'An API key cannot contain control characters (such as a line break, tab or NUL). Paste the key again without them.';

function mockHasControlCharacter(value: string): boolean {
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

async function mockPutAnalyzerEndpointKey(id: string, key: string | null): Promise<UserSettings> {
  await wait(50);
  const ep = mockEndpointOrThrow(id);
  if (typeof key === 'string' && mockHasControlCharacter(key)) {
    throw new AnalyzerEndpointError(400, 'invalid', MOCK_ENDPOINT_KEY_CONTROL_CHARACTER_RULE, [
      { path: ['key'], message: MOCK_ENDPOINT_KEY_CONTROL_CHARACTER_RULE },
    ]);
  }
  if (key && key.trim().length > 0) mockEndpointKeyOrigins[id] = new URL(ep.baseUrl).origin;
  else delete mockEndpointKeyOrigins[id];
  return mockSettingsWithEndpoints(mockEndpoints());
}

/* #3084 F5 review, item 7 — mockEndpointFromInput refuses at save time (matching
   the server), so the mock CRUD functions never populate
   MOCK_USER_SETTINGS.droppedEndpointEntries themselves. PR 3d's own tests seed
   it directly (its mock-mode UI tests need a dropped entry to show the banner
   against), so this must actually filter, not no-op, or 3d's "Got it" test
   would pass for the wrong reason (nothing to hide in the first place). */
async function mockAcknowledgeDroppedEndpointEntries(archiveIds: string[]): Promise<UserSettings> {
  await wait(50);
  const acked = new Set(archiveIds);
  /* `droppedEndpointEntries` is readOnly in the generated UserSettings (it is
     response-only on the real server — the acknowledge route is the only
     writer), so the mock mutates it through a mutable view, the same way
     `configOverrides` is persisted above. */
  const mutable = MOCK_USER_SETTINGS as { droppedEndpointEntries: UserSettings['droppedEndpointEntries'] };
  mutable.droppedEndpointEntries = (MOCK_USER_SETTINGS.droppedEndpointEntries ?? []).filter(
    (e) => !acked.has(e.archiveId ?? ''),
  );
  return mockSettingsWithEndpoints(mockEndpoints());
}
async function realAcknowledgeDroppedEndpointEntries(archiveIds: string[]): Promise<UserSettings> {
  return analyzerEndpointRequest('/api/user/settings/dropped-endpoint-entries/acknowledge', {
    method: 'POST',
    body: JSON.stringify({ archiveIds }),
  });
}

/** Test-only (#3084): seed mock settings the way a file saved before PR 3d would
    look. The mock PUT refuses endpoint model ids until PR 3d (P23, Task 3a.5), so
    a reference cannot be created through it. */
export function _setMockUserSettingsForTest(
  patch: Partial<UserSettings> & { configOverrides?: Record<string, string> },
): void {
  Object.assign(MOCK_USER_SETTINGS, patch);
}


/* ── Audiobook export ───────────────────────────────────────────────────
   POST /api/books/:bookId/exports creates a job. The modal polls
   getBookExport until status === 'done' and follows downloadUrl. The
   `exportIncomplete` field of the throwable error gives the modal a
   per-chapter list so it can render a "Regenerate missing chapters"
   CTA inline. */
export class ExportIncompleteError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`Export incomplete: ${missing.length} chapter(s) need audio first.`);
    this.name = 'ExportIncompleteError';
    this.missing = missing;
  }
}

async function realCreateBookExport(
  bookId: string,
  body: BookExportRequest,
): Promise<BookExportJob> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/exports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 409) {
    const err = (await res.json().catch(() => ({}))) as {
      error?: string;
      missing?: string[];
      message?: string;
    };
    /* srv-28 — the disk guard's block verdict also 409s, but it carries
       `error: 'disk_full'` + a `message`, not a `missing` list. Surface its
       message verbatim rather than mislabelling it as an incomplete export. */
    if (err.error === 'disk_full') {
      throw new Error(err.message ?? 'Not enough disk space to export this book.');
    }
    throw new ExportIncompleteError(err.missing ?? []);
  }
  if (!res.ok)
    throw new Error(
      `Export request failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realListBookExports(bookId: string): Promise<BookExportJob[]> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/exports`);
  if (!res.ok)
    throw new Error(`List exports failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

async function realGetBookExport(bookId: string, exportId: string): Promise<BookExportJob> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/exports/${encodeURIComponent(exportId)}`,
  );
  if (!res.ok)
    throw new Error(`Export poll failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

/* Cancels a running export. Idempotent on already-terminal jobs (server
   returns 204 either way). 404 is treated as a no-op — the modal still
   wants to dismiss locally even if the server lost the job. */
async function realCancelBookExport(bookId: string, exportId: string): Promise<void> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/exports/${encodeURIComponent(exportId)}`,
    { method: 'DELETE' },
  );
  if (res.status === 404 || res.status === 204) return;
  if (!res.ok)
    throw new Error(
      `Export cancel failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
}

/* Plan 67 — mint (or look up) a slugged share URL for the book. The
   server caches the slug per bookId so a second call returns the same
   URL — no re-mint churn. The frontend opens a copy-to-clipboard modal
   with the URL on success. */
async function realCreateBookShareLink(bookId: string): Promise<BookShareLink> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok)
    throw new Error(
      `Share-link mint failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realGetExportLanUrls(): Promise<ExportLanInfo> {
  const res = await fetch(`/api/export/lan`);
  if (!res.ok)
    throw new Error(
      `LAN URL probe failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realCreatePairSession(label?: string): Promise<PairSessionInfo> {
  const trimmed = label?.trim();
  const res = await fetch(`/api/pair/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(trimmed ? { label: trimmed } : {}),
  });
  // #2278 review Finding 2 — parses the server's JSON `{ error }` body (see
  // apiErrorFromResponse below) rather than embedding the raw response text:
  // a 403 here now carries port-correct pairing guidance (pairingOriginHint()
  // on the server) that PairDeviceModal renders verbatim instead of its own
  // hardcoded copy.
  if (!res.ok) throw await apiErrorFromResponse(res, `pair session failed (${res.status})`);
  return res.json();
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** True when `message` came from the server's own JSON `{ error }` body
     *  (#2278 review round 3, Finding 1) — false when apiErrorFromResponse
     *  fell back to a synthetic "<action> failed (<status>)" string because
     *  the body was absent, not JSON, or had no `error` field (e.g. an HTML
     *  403 from an interposed proxy or the :443 forwarder). A caller that
     *  renders `message` as the user's ENTIRE explanation — not just logs it
     *  — MUST gate on this rather than on `message` being non-empty: the
     *  synthetic fallback is always non-empty too, so an emptiness check
     *  can't tell a real server sentence from a bare developer string.
     *  Defaults false — every direct `new ApiError(...)` call that bypasses
     *  apiErrorFromResponse is, by construction, not a confirmed server
     *  message. */
    readonly fromServer: boolean = false,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Build an ApiError from a non-ok Response, preferring the server's own
 *  JSON `{ error }` body over a synthetic `fallback` string (#2278). Several
 *  LAN-guard 401/403 bodies carry actionable, port-correct guidance (e.g.
 *  `pairingOriginHint()` on the server) that the UI renders verbatim —
 *  discarding it here would silently regress that. Falls back to `fallback`
 *  (with `fromServer: false`) when the body is absent, not JSON, or has no
 *  non-empty string `error` field.
 *
 *  The rendered `message` deliberately stays short in the fallback case — a
 *  reverse proxy's HTML error page is not a sentence to show a reader — so
 *  the raw body is logged instead (#2278 review round 4, Finding 9). Without
 *  it a gateway/proxy fault surfaces as a bare status code with no diagnostic
 *  anywhere, including devtools. */
async function apiErrorFromResponse(res: Response, fallback: string): Promise<ApiError> {
  const text = await res.text().catch(() => '');
  let parsed: { error?: unknown } | null = null;
  try {
    parsed = JSON.parse(text) as { error?: unknown };
  } catch {
    /* not JSON — the fallback path below owns this case */
  }
  if (typeof parsed?.error === 'string' && parsed.error.length > 0) {
    return new ApiError(parsed.error, res.status, true);
  }
  console.error(`${fallback}${text ? `: ${text.slice(0, 500)}` : ` ${res.statusText}`}`);
  return new ApiError(fallback, res.status, false);
}

async function realCreateDevicePairSession(body: { label: string; selfBind?: boolean }) {
  const res = await fetch('/api/devices/pair-session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw await apiErrorFromResponse(res, `pair-session failed (${res.status})`);
  return res.json() as Promise<{ url: string; code: string; expiresAt: number; friendlyUrl?: string }>;
}
async function realListDevices() {
  const res = await fetch('/api/devices');
  if (!res.ok) throw await apiErrorFromResponse(res, `list devices failed (${res.status})`);
  return res.json() as Promise<{ devices: PublicDevice[] }>;
}
async function realRevokeDevice(id: string) {
  const res = await fetch(`/api/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
  // Deliberately NOT apiErrorFromResponse (#2278 review round 3, nit): the
  // card's own revokeLoopbackOnlyHint substitutes for this on 403 regardless
  // of what the server said (the server's message here is a generic, non-
  // port "Devices can only be revoked from the host UI.", not the guidance
  // the card needs), so parsing the body would only cost a fetch-body read
  // with no caller ever reading the result. The 404 ("Unknown device.") is
  // collateral loss from the same choice, not a separate oversight — revoke
  // has no UI path that renders a 404 message differently from any other.
  if (!res.ok) throw new ApiError(`revoke failed (${res.status})`, res.status);
  return res.json() as Promise<{ ok: true }>;
}
async function realRegenerateLanCert() {
  const res = await fetch('/api/lan/cert/regenerate', { method: 'POST' });
  if (!res.ok) throw await apiErrorFromResponse(res, `regenerate cert failed (${res.status})`);
  return res.json() as Promise<{ hosts: string[] }>;
}
export interface LanCertStatus {
  requested: boolean;
  active: boolean;
  /** The port the server actually bound (#2278) — read this instead of
      hardcoding 8443: window.location.port is empty on the castwright.local
      and :443-forwarder paths, exactly when the real port is unknowable
      client-side. NOT necessarily an HTTPS port — this is whatever the server
      bound, HTTP or HTTPS; check `active` before composing an `https://` URL
      from it. The response is an unchecked cast, so a body missing this field
      types as `number` but reads `undefined`: composition sites must also
      check it is a real port (see lan-access-card.tsx's loopbackHttpsOrigin). */
  boundPort: number;
  health: 'healthy' | 'missing' | 'expired';
  certHosts: string[];
  currentLanIps: string[];
  uncoveredIps: string[];
  expiresAt: string | null;
}
async function realGetLanCertStatus(): Promise<LanCertStatus> {
  const res = await fetch('/api/lan/cert/status');
  if (!res.ok) throw new ApiError(`cert status failed (${res.status})`, res.status);
  return res.json() as Promise<LanCertStatus>;
}
async function realRedeemBrowserPair(body: { code: string }) {
  const res = await fetch('/api/pair/redeem-browser', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new ApiError(`redeem failed (${res.status})`, res.status);
  return res.json() as Promise<{ label: string; expiresAt: string }>;
}

const mockCreateDevicePairSession = async (
  _b: { label: string; selfBind?: boolean },
): Promise<{ url: string; code: string; expiresAt: number; friendlyUrl?: string }> => ({
  url: `https://mock.local:8443/#/pair?c=MOCKCODEMOCKCODE`,
  code: 'MOCKCODEMOCKCODE',
  expiresAt: Date.now() + 300_000,
  friendlyUrl: 'https://castwright.local/#/pair?c=MOCKCODEMOCKCODE',
});
const mockListDevices = async () => ({ devices: [] as PublicDevice[] });
const mockRevokeDevice = async (_id: string) => ({ ok: true as const });
const mockRegenerateLanCert = async () => ({
  hosts: ['localhost', 'castwright.local', 'castwright.dev.local', '192.168.1.42'],
});
const mockGetLanCertStatus = async (): Promise<LanCertStatus> => ({
  requested: true,
  active: false,
  boundPort: 8443,
  health: 'missing',
  certHosts: [],
  currentLanIps: ['192.168.1.42'],
  uncoveredIps: [],
  expiresAt: null,
});
const mockRedeemBrowserPair = async (_b: { code: string }) =>
  ({ label: 'This browser', expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString() });

/* Plan 75 — portable book bundle (single .zip with state + manuscript +
   audio + cover + change-log for one book). The export returns the
   bundle as a Blob the caller can save via URL.createObjectURL + an
   anchor click. The import POSTs a multipart `file` field and returns
   the resolved bookId / targetPath so the library view can refresh and
   navigate. */
export interface PortableImportResult {
  bookId: string;
  targetPath: string;
  importedFiles: number;
  conflict?: { strategy: 'rename' | 'overwrite' | 'fail'; renamedTo?: string };
  restored: 'complete' | 'no-cast' | 'not-confirmed';
}

/* #6396 — a refused export or import shows the server's own sentence: `message`,
   or `error` when there is no `message` (`book_busy`). */
async function portableRefusal(res: Response, fallback: string): Promise<Error> {
  const text = await res.text().catch(() => '');
  let body: { message?: unknown; error?: unknown } | null = null;
  try {
    body = JSON.parse(text) as { message?: unknown; error?: unknown } | null;
  } catch {
    /* not JSON: the fallback below */
  }
  const sentence = [body?.message, body?.error].find((s) => typeof s === 'string' && s !== '');
  if (typeof sentence === 'string') return new Error(sentence);
  console.error(`${fallback} ${text.slice(0, 500) || res.statusText}`);
  return new Error(fallback);
}

export interface PortableExport {
  blob: Blob;
  /** Set when the backup lacks the book's confirmed cast (#6714). */
  missingCast?: NonNullable<
    ApiPaths['/api/books/{bookId}/export/portable']['get']['responses'][200]['headers']['X-Backup-Missing-Cast']
  >;
}

async function realExportPortable(bookId: string): Promise<PortableExport> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/export/portable`);
  if (!res.ok)
    throw await portableRefusal(res, `The server couldn't export this book (${res.status}).`);
  const flag = res.headers.get('X-Backup-Missing-Cast') as PortableExport['missingCast'] | null;
  return { blob: await res.blob(), missingCast: flag ?? undefined };
}

async function realImportPortable(file: File): Promise<PortableImportResult> {
  const form = new FormData();
  form.append('file', file, file.name);
  const res = await fetch(`/api/import/portable`, { method: 'POST', body: form });
  if (!res.ok)
    throw await portableRefusal(res, `The server couldn't import this backup (${res.status}).`);
  return res.json();
}

async function mockExportPortable(_bookId: string): Promise<PortableExport> {
  await wait(120);
  /* Tiny valid empty-zip (EOCD only) so a real save-as click does
     trigger a browser download under VITE_USE_MOCKS=true. */
  /* #6714 — e2e specs seed `window.__mockPortableMissingCast` to reach the
     missing-cast warning, which only the real server can otherwise produce. */
  const missingCast =
    typeof window !== 'undefined'
      ? (window as unknown as { __mockPortableMissingCast?: PortableExport['missingCast'] })
          .__mockPortableMissingCast
      : undefined;
  return {
    missingCast,
    blob: new Blob([new Uint8Array([0x50, 0x4b, 0x05, 0x06].concat(Array(18).fill(0)))], {
      type: 'application/zip',
    }),
  };
}

async function mockImportPortable(file: File): Promise<PortableImportResult> {
  await wait(150);
  const baseTitle = file.name.replace(/\.portable\.zip$/i, '').replace(/\.zip$/i, '');
  return {
    bookId: `imported__standalones__${baseTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    targetPath: `(mock workspace)/${baseTitle}`,
    importedFiles: 5,
    conflict: { strategy: 'rename', renamedTo: `${baseTitle} (imported)` },
    restored: 'complete',
  };
}

/* Mock path: simulate a ~3 s build by ticking a fake job through three
   progress phases. The "downloadUrl" points at a data: URL so a real
   click does fire a browser download under VITE_USE_MOCKS=true (it'll
   just be a tiny stub zip). */
const MOCK_EXPORT_JOBS = new Map<string, BookExportJob>();
const MOCK_EXPORT_TIMERS = new Map<string, ReturnType<typeof setTimeout>[]>();

async function mockCreateBookExport(
  bookId: string,
  body: BookExportRequest,
): Promise<BookExportJob> {
  await wait(120);
  const id = `exp_${makeSecureUuid().slice(0, 10)}`;
  const job: BookExportJob = {
    id,
    bookId,
    format: body.format,
    captionFileFormat: body.captionFileFormat,
    captionGranularity: body.captionGranularity,
    captionScope: body.captionScope,
    destination: body.destination,
    status: 'in_progress',
    filename:
      body.format === 'captions'
        ? `Mock audiobook.${body.captionGranularity}.${body.captionFileFormat}${body.captionScope === 'per-chapter' ? '.zip' : ''}`
        : `Mock audiobook.${body.format === 'mp3-zip' ? 'zip' : 'm4b'}`,
    sizeBytes: null,
    progress: 0,
    downloadUrl: null,
    syncPath: null,
    errorReason: null,
    createdAt: new Date().toISOString(),
    completedAt: null,
  };
  MOCK_EXPORT_JOBS.set(id, job);

  /* Tick progress so a real poller observes the same lifecycle as live. */
  const timers: ReturnType<typeof setTimeout>[] = [];
  timers.push(
    setTimeout(() => {
      const j = MOCK_EXPORT_JOBS.get(id);
      if (j) MOCK_EXPORT_JOBS.set(id, { ...j, progress: 0.25 });
    }, 700),
  );
  timers.push(
    setTimeout(() => {
      const j = MOCK_EXPORT_JOBS.get(id);
      if (j) MOCK_EXPORT_JOBS.set(id, { ...j, progress: 0.6 });
    }, 1500),
  );
  timers.push(
    setTimeout(() => {
      const j = MOCK_EXPORT_JOBS.get(id);
      if (!j) return;
      const blob = new Blob([new Uint8Array([0x50, 0x4b, 0x05, 0x06].concat(Array(18).fill(0)))], {
        type: 'application/zip',
      });
      MOCK_EXPORT_JOBS.set(id, {
        ...j,
        status: 'done',
        progress: 1,
        sizeBytes: 22,
        downloadUrl: URL.createObjectURL(blob),
        syncPath:
          body.destination === 'sync-folder'
            ? 'C:\\Users\\you\\OneDrive\\Audiobooks\\Mock.zip'
            : null,
        completedAt: new Date().toISOString(),
      });
    }, 2400),
  );
  MOCK_EXPORT_TIMERS.set(id, timers);
  return job;
}

async function mockListBookExports(bookId: string): Promise<BookExportJob[]> {
  await wait(40);
  return [...MOCK_EXPORT_JOBS.values()]
    .filter((j) => j.bookId === bookId)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

async function mockGetBookExport(_bookId: string, exportId: string): Promise<BookExportJob> {
  await wait(40);
  const job = MOCK_EXPORT_JOBS.get(exportId);
  if (!job) throw new Error('Mock export not found.');
  return job;
}

/* How long a mock job reads `cancelling` before `cancelled`. Longer than the
   800 ms export poll, so a mock-mode poller observes the in-between state. */
const MOCK_EXPORT_CANCEL_MS = 1200;

async function mockCancelBookExport(_bookId: string, exportId: string): Promise<void> {
  await wait(20);
  const job = MOCK_EXPORT_JOBS.get(exportId);
  /* Terminal jobs stay as they are. A job already cancelling keeps its pending
     timer: clearing it would leave the job cancelling for good. */
  if (!job || (job.status !== 'queued' && job.status !== 'in_progress')) return;
  for (const t of MOCK_EXPORT_TIMERS.get(exportId) ?? []) clearTimeout(t);
  MOCK_EXPORT_JOBS.set(exportId, { ...job, status: 'cancelling', errorReason: null });
  MOCK_EXPORT_TIMERS.set(exportId, [
    setTimeout(() => {
      const j = MOCK_EXPORT_JOBS.get(exportId);
      if (!j) return;
      MOCK_EXPORT_JOBS.set(exportId, {
        ...j,
        status: 'cancelled',
        completedAt: new Date().toISOString(),
        errorReason: 'Cancelled by user.',
      });
    }, MOCK_EXPORT_CANCEL_MS),
  ]);
}

/* Plan 67 — mock the slug minter so the design-fixture mode shows a
   plausible share URL without round-tripping a server. Stable per
   bookId (memoised in module-scope) so a second click hands back the
   same string, matching the real route's idempotent contract. */
const MOCK_SHARE_LINKS = new Map<string, BookShareLink>();
async function mockCreateBookShareLink(bookId: string): Promise<BookShareLink> {
  await wait(120);
  const cached = MOCK_SHARE_LINKS.get(bookId);
  if (cached) return cached;
  /* 12-char Crockford-style base32 slug, same alphabet as the server's
     newSlug() — matches the SLUG_RE on the share route so the regex
     pattern in e2e tests is satisfied in mock mode too. */
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const slug = makeSecureRandom(alphabet, 12);
  const link: BookShareLink = {
    slug,
    url: `${window.location.origin}/share/${slug}`,
  };
  MOCK_SHARE_LINKS.set(bookId, link);
  return link;
}

async function mockGetExportLanUrls(): Promise<ExportLanInfo> {
  await wait(20);
  /* HTTPS + token + caFingerprint so the companion Pair-a-device QR has a
     complete payload to render in mock mode (the export modal just renders
     urls[0], so https is harmless there). */
  return {
    urls: ['https://192.168.1.42:8443'],
    port: 8443,
    protocol: 'https',
    token: 'mock-lan-token-0123456789abcdef',
    caFingerprint:
      'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89',
  };
}

export async function mockCreatePairSession(_label?: string): Promise<PairSessionInfo> {
  await wait(20);
  const hostPort = '192.168.1.42:8443';
  const code = 'K7QF3M2P';
  const fpTag = '1CR5AYMZRKMGWCTRFPHCFV0H6R';
  return {
    qrPayload: `https://www.castwright.ai/pair?${new URLSearchParams({ h: hostPort, c: code, f: fpTag }).toString()}`,
    hostPort,
    port: 8443,
    code,
    fpTag,
    expiresAt: Date.now() + 300000,
  };
}

/* GPU queue state — surfaces the capacity-wait depth + live per-device VRAM
   from the server so the top-bar pill can prefix "GPU busy · N waiting ·"
   when a session is waiting behind another's sidecar call for GPU capacity.
   See server/src/tts/sidecar.ts (getCapacityWaiterCount) +
   server/src/gpu/capacity-probe.ts + server/src/routes/gpu-queue.ts. */
export interface GpuQueueDevice {
  kind: 'cuda' | 'rocm' | 'mps' | 'cpu';
  index: number;
  label: string;
  totalMb: number;
  freeMb: number;
}

export interface GpuQueueState {
  /** Number of synth ops currently parked behind a no-capacity 503, waiting
      for VRAM to free up. */
  queueDepth: number;
  /** Live per-device VRAM reading, same shape the sidecar's /capacity
      reports. */
  devices: GpuQueueDevice[];
  /** #4066 — the last time a voice design or a Quality op unloaded resident
      TTS models to free VRAM (server/src/gpu/tts-auto-free-notice.ts), or
      null. Absent on an older server. */
  lastTtsAutoFree?: TtsAutoFreeNotice | null;
}

export type TtsAutoFreeNotice = ApiComponents['schemas']['TtsAutoFreeNotice'];

async function realGetGpuQueueState(): Promise<GpuQueueState> {
  /* Permissive: a 404 / 5xx (older server, partial deploy, hot-reload
     mid-poll) shouldn't surface as a user-visible failure. The
     useTtsLifecycle caller treats a rejected promise as "clear the
     depth" — the pill drops back to its default label. */
  const res = await fetch('/api/gpu/queue');
  if (!res.ok) {
    throw new Error(`GPU queue probe HTTP ${res.status}`);
  }
  return (await res.json()) as GpuQueueState;
}

async function mockGetGpuQueueState(): Promise<GpuQueueState> {
  /* Mocks don't run a real capacity-wait loop — generation is local +
     synchronous under VITE_USE_MOCKS=true, so the queue is always empty.
     The shape stays contract-correct so any future visual regression on
     the pill's "GPU busy · N waiting ·" prefix can be exercised by
     stubbing the api surface in tests. */
  await wait(20);
  return { queueDepth: 0, devices: [], lastTtsAutoFree: null };
}

/* Task 16/16.5 (#1230 item 2, #2974) — outcome of the most recent code-43
   streak trip (server/src/gpu/auto-revert.ts), polled on the same cadence as
   /api/gpu/queue so useTtsLifecycle can surface the "auto-reverted: ..." or
   "not tied to a specific GPU card... manual investigation" toast. `null`
   means nothing has tripped since the server booted. */
export type GpuTripStatus =
  | { status: 'reverted'; card: unknown; engines: string[]; toast: string; seq: number }
  | { status: 'unrevertable'; toast: string; seq: number }
  | { status: 'failed'; toast: string; seq: number }
  | null;

async function realGetGpuTripStatus(): Promise<GpuTripStatus> {
  const res = await fetch('/api/gpu/trip-status');
  if (!res.ok) {
    throw new Error(`GPU trip-status probe HTTP ${res.status}`);
  }
  return (await res.json()) as GpuTripStatus;
}

async function mockGetGpuTripStatus(): Promise<GpuTripStatus> {
  // Mocks never run a real supervisor / code-43 streak — nothing has tripped.
  await wait(20);
  return null;
}

/* fs-18 — one-shot diagnostics board for the Admin watch console. Mirrors the
   DiagnosticsResponse schema in openapi.yaml; see server/src/routes/diagnostics.ts.
   Polled by the Admin view + the top-bar status dot (~30 s cadence). */
export type DiagnosticsStatus = 'ok' | 'warn' | 'fail';
export type DiagnosticsCheckId =
  | 'gpu'
  | 'sidecar'
  | 'asr'
  | 'analyzer'
  | 'gemini'
  | 'ffmpeg'
  | 'disk';

export interface DiagnosticsCheck {
  id: DiagnosticsCheckId;
  label: string;
  status: DiagnosticsStatus;
  detail: string;
  value?: string | number | null;
}

export interface DiagnosticsResponse {
  ts: string;
  overall: DiagnosticsStatus;
  checks: DiagnosticsCheck[];
}

async function realGetDiagnostics(): Promise<DiagnosticsResponse> {
  const res = await fetch('/api/diagnostics');
  if (!res.ok) {
    throw new Error(`Diagnostics probe HTTP ${res.status}`);
  }
  return (await res.json()) as DiagnosticsResponse;
}

async function mockGetDiagnostics(): Promise<DiagnosticsResponse> {
  /* Mocks have no real processes to probe — generation is local + synchronous
     under VITE_USE_MOCKS=true. Return a contract-correct all-green board so the
     Admin view + status dot render their healthy state in tests / demos. */
  await wait(40);
  return {
    ts: '2026-01-01T00:00:00.000Z',
    overall: 'ok',
    checks: [
      {
        id: 'gpu',
        label: 'GPU / VRAM',
        status: 'ok',
        detail: 'cuda · 1.2 / 8.0 GB reserved',
        value: '1.2/8.0 GB',
      },
      {
        id: 'sidecar',
        label: 'Voice engine',
        status: 'ok',
        detail: 'reachable · kokoro, qwen',
        value: 'kokoro, qwen',
      },
      { id: 'asr', label: 'ASR (Whisper)', status: 'ok', detail: 'off — content-QA disabled' },
      {
        id: 'analyzer',
        label: 'Analyzer (Ollama)',
        status: 'ok',
        detail: 'reachable · model resident',
      },
      { id: 'gemini', label: 'Analyzer (Gemini)', status: 'ok', detail: 'not in use' },
      { id: 'ffmpeg', label: 'ffmpeg / ffprobe', status: 'ok', detail: 'both present' },
      { id: 'disk', label: 'Free disk', status: 'ok', detail: '142 GB free', value: 142 },
    ],
  };
}

/* fs-21 — first-run readiness. Generated from openapi.yaml (fe-57 / #1883):
   these were hand-mirrored from server/src/routes/setup-readiness.ts until the
   /api/setup/* surface was described in the contract. Do NOT hand-edit —
   change openapi.yaml and run `npm run openapi:types`. */
export type BlockerCause = ApiComponents['schemas']['BlockerCause'];
export type BlockerActionKind = ApiComponents['schemas']['BlockerActionKind'];
export type BlockerAction = ApiComponents['schemas']['BlockerAction'];
export type BlockerDiagnosis = ApiComponents['schemas']['BlockerDiagnosis'];
export type SetupReadiness = ApiComponents['schemas']['SetupReadiness'];

async function realGetSetupReadiness(signal?: AbortSignal): Promise<SetupReadiness> {
  const res = await fetch('/api/setup/readiness', { signal });
  if (!res.ok) throw new Error(`readiness ${res.status}`);
  return (await res.json()) as SetupReadiness;
}

/* fs-38 Part A — models-status wizard single source. Generated from
   openapi.yaml (fe-57 / #1883): hand-mirrored from
   server/src/tts/models-status.ts until the /api/setup/* surface was
   described in the contract. Do NOT hand-edit — change openapi.yaml and run
   `npm run openapi:types`. */
export type EngineHealthState = ApiComponents['schemas']['EngineStatus']['state'];
export type PackageFault = ApiComponents['schemas']['EngineStatus']['packageFault'];
export type RuntimeProcessState = ApiComponents['schemas']['RuntimeStatus']['process'];
/* NeedsAnswer is a UI key-set label (the wizard's guided-question answer
   key), not a wire field on any /api/setup/* response — openapi.yaml has no
   schema for it, so it stays hand-written here. */
export type NeedsAnswer = 'expressive-or-multilingual' | 'simple-english';
export type EngineRecommendation = ApiComponents['schemas']['EngineRecommendation'];
export type RecommendationSet = ApiComponents['schemas']['RecommendationSet'];
export type ModelsStatus = ApiComponents['schemas']['ModelsStatus'];

async function realGetModelsStatus(): Promise<ModelsStatus> {
  const res = await fetch('/api/setup/models-status');
  if (!res.ok) throw new Error(`models-status failed: HTTP ${res.status}`);
  return (await res.json()) as ModelsStatus;
}

/* Exported so unit tests can drive it directly (the `api.*` indirection locks
   USE_MOCKS at import). Latches not-ready into sessionStorage from the
   ?setup=notready param so the state survives the redirect to #/setup, where
   the query param is gone. */

function mockBlocker(status: 'pass' | 'warn' | 'fail'): BlockerDiagnosis {
  if (status === 'pass') return { status: 'pass', cause: 'pass', message: 'Ready', remediation: '' };
  if (status === 'warn')
    return {
      status: 'warn',
      cause: 'pass',
      message: 'Analyzer ready — no backup analyzer configured.',
      remediation: '',
    };
  return { status: 'fail', cause: 'venv-missing', message: 'Not set up', remediation: 'Set it up.' };
}

/* The sidecar's venv-missing failure in the notReady branch below, copied
   verbatim from the server's real diagnoseSidecar() venv-missing case
   (server/src/routes/setup-diagnosis.ts) so this mock's message/action text
   can't silently drift from the real API contract. Unlike the generic
   mockBlocker('fail') shape, this one carries an `action` — BlockerFixAction
   (src/components/blocker-fix-action.tsx) renders nothing without one, so a
   bare mockBlocker('fail') can never drive an e2e fix-action click. */
const mockSidecarVenvMissing: BlockerDiagnosis = {
  status: 'fail',
  cause: 'venv-missing',
  message: 'Voice engine runtime not set up.',
  remediation:
    'Set up the voice engine runtime — a one-time download that takes about 8 GB of disk space for NVIDIA, up to 19 GB for AMD and 2 GB for CPU.',
  action: { kind: 'venv-bootstrap', label: 'Set up the voice engine runtime' },
};

/* Copied from the server's diagnoseFfmpeg() in a container. */
const mockFfmpegMissingInContainer: BlockerDiagnosis = {
  status: 'fail',
  cause: 'both-missing',
  message: 'ffmpeg and ffprobe are not on PATH.',
  remediation: 'Install ffmpeg with the button.',
  action: { kind: 'ffmpeg-install', label: 'Install ffmpeg' },
};

/** As the server's setup-readiness route derives it from the config (#6319). */
function mockSpeechCheckMode(): SetupReadiness['speechCheck']['mode'] {
  if (!MOCK_CONFIG_VALUES['qa.asr.enabled']?.effective) return 'off';
  const device = String(MOCK_CONFIG_VALUES['qa.asr.device']?.effective ?? '');
  return device.trim().toLowerCase().startsWith('cuda') ? 'gpu' : 'cpu';
}

export async function mockGetSetupReadiness(): Promise<SetupReadiness> {
  if (window.location.hash.includes('setup=notready')) {
    sessionStorage.setItem('mock-setup-readiness', 'notready');
  }
  const notReady = sessionStorage.getItem('mock-setup-readiness') === 'notready';
  /* e2e-only escape hatch: BlockerFixAction's venv-bootstrap job talks to raw
     fetch() (network-mocked directly by Playwright in e2e), not this JS mock,
     so it has no way to tell this function the venv got installed. The
     setup-checker-venv-fix e2e spec flips this flag once its mocked job
     reaches 'installed', so the resulting onDone -> onRefetch actually
     observes the fix instead of replaying the same failure forever. */
  const sidecarFixed = sessionStorage.getItem('mock-venv-fixed') === 'true';
  /* Same e2e hatch for a container without ffmpeg (setup-ffmpeg-container spec):
     `mock-container` is seeded before load, `mock-ffmpeg-fixed` once the stubbed
     install job reaches 'installed'. */
  const ffmpegMissing =
    sessionStorage.getItem('mock-container') === 'true' &&
    sessionStorage.getItem('mock-ffmpeg-fixed') !== 'true';
  return notReady
    ? {
        ready: false,
        completedAt: null,
        blockers: {
          sidecar: sidecarFixed ? mockBlocker('pass') : mockSidecarVenvMissing,
          ffmpeg: ffmpegMissing ? mockFfmpegMissingInContainer : mockBlocker('pass'),
          tts: mockBlocker('fail'),
          analyzer: mockBlocker('fail'),
        },
        info: { gpu: 'CPU — no GPU detected', vramTotalMb: null },
        speechCheck: { mode: mockSpeechCheckMode(), library: 'not-needed' },
      }
    : {
        ready: true,
        completedAt: '2026-06-12T00:00:00.000Z',
        blockers: { sidecar: mockBlocker('pass'), ffmpeg: mockBlocker('pass'), tts: mockBlocker('pass'), analyzer: mockBlocker('pass') },
        info: { gpu: 'cuda · 1.2 / 8.0 GB reserved', vramTotalMb: 8192 },
        speechCheck: { mode: mockSpeechCheckMode(), library: 'missing' },
      };
}

export async function mockGetModelsStatus(): Promise<ModelsStatus> {
  return {
    runtime: { installedOnDisk: true, pythonFound: true, process: 'ready', profile: 'nvidia', wantedProfile: 'nvidia', needsRebuild: null, fallback: null, job: null, kokoroCpuReason: null },
    engines: {
      // Consistent with mockGetModelInventory (all three present + installState
      // 'ready'): a real backend derives both from the same disk state, so
      // models-status must not report an on-disk engine as 'not-installed'.
      // The Model Manager's row toggle label is now single-sourced from here
      // (see engineInstallLabel in model-manager.tsx), so any drift from the
      // inventory would surface as a label/card mismatch.
      kokoro: { state: 'ready', packageBroken: false, packageFault: 'ok' },
      qwen: { state: 'ready', packageBroken: false, packageFault: 'ok' },
      coqui: { state: 'ready', packageBroken: false, packageFault: 'ok' },
    },
    info: { gpu: 'CPU — no GPU detected', vramTotalMb: null },
    recommendation: {
      expressiveOrMultilingual: {
        engine: 'qwen',
        modelKey: 'qwen3-tts-0.6b',
        reason: 'Expressive and multilingual — the multi-cast default.',
        // keep in sync with server CAVEAT_VRAM (server/src/tts/engine-recommendation.ts)
        caveat:
          "May not fit this GPU's memory — you can run Qwen on CPU (slower) via the voice-engine device setting, or pick Kokoro below for fast English-only voices.",
        alternate: 'coqui',
      },
      simpleEnglish: {
        engine: 'kokoro',
        modelKey: 'kokoro-v1',
        reason: 'Fast and light — runs comfortably on low VRAM or CPU.',
        caveat: null,
        alternate: null,
      },
    },
  };
}

/* fe-57 (#1883) — the last /api/setup/* response still written inline. Aliased
   so invariant 1 of plan 270 holds for the whole surface, not most of it. */
export type SetupCompleteResponse = ApiComponents['schemas']['SetupCompleteResponse'];

async function realCompleteSetup(): Promise<SetupCompleteResponse> {
  const res = await fetch('/api/setup/complete', { method: 'POST' });
  if (!res.ok) throw new Error(`complete ${res.status}`);
  return (await res.json()) as SetupCompleteResponse;
}

export async function mockCompleteSetup(): Promise<SetupCompleteResponse> {
  return { completedAt: '2026-06-12T00:00:00.000Z', corruptSettingsFile: false };
}

// --- tour status ---
type TourStatus = { completedAt: string | null };
type TourCompleteResponse = { completedAt: string; corruptSettingsFile: boolean };

async function realGetTourStatus(): Promise<TourStatus> {
  const res = await fetch('/api/tour/status');
  if (!res.ok) throw new Error(`tour status ${res.status}`);
  return (await res.json()) as TourStatus;
}
async function realCompleteTour(): Promise<TourCompleteResponse> {
  const res = await fetch('/api/tour/complete', { method: 'POST' });
  if (!res.ok) throw new Error(`tour complete ${res.status}`);
  return (await res.json()) as TourCompleteResponse;
}

let mockTourCompletedAt: string | null = null;
export async function mockGetTourStatus(): Promise<TourStatus> {
  return { completedAt: mockTourCompletedAt };
}
export async function mockCompleteTour(): Promise<TourCompleteResponse> {
  mockTourCompletedAt = new Date().toISOString();
  return { completedAt: mockTourCompletedAt, corruptSettingsFile: false };
}
export function _resetMockTour(): void {
  mockTourCompletedAt = null;
}

/* fe-57 (#1883) — was hand-written and field-for-field identical to the
   contract's SetupSmokeResponse. Aliased so POST /api/setup/smoke has one
   author like the rest of the surface. Name kept so consumers don't churn. */
export type SmokeTestResult = ApiComponents['schemas']['SetupSmokeResponse'];

async function realRunSmokeTest(): Promise<SmokeTestResult> {
  const res = await fetch('/api/setup/smoke', { method: 'POST' });
  if (!res.ok) throw new Error(`smoke ${res.status}`);
  return (await res.json()) as SmokeTestResult;
}

export async function mockRunSmokeTest(): Promise<SmokeTestResult> {
  await wait(800);
  return {
    ok: true,
    url: stubAudioA,
    durationSec: 3.2,
    analyzerOk: true,
    analyzerDetail: '(mock)',
  };
}

export async function mockGetSidecarHealth(): Promise<SidecarHealth> {
  /* Mocks pretend everything's healthy — generation is local and synchronous
     under VITE_USE_MOCKS=true, so there's no real sidecar to probe. */
  await wait(80);
  /* e2e seed: fields set here override the healthy defaults below. */
  const seeded = (globalThis as unknown as { __SEED_SIDECAR_HEALTH__?: Partial<SidecarHealth> })
    .__SEED_SIDECAR_HEALTH__;
  return {
    status: 'reachable',
    url: '(mock)',
    engines: ['coqui', 'kokoro', 'qwen', 'gemini'],
    modelLoaded: MOCK_SIDECAR_MODEL_LOADED,
    loading: false,
    kokoroLoaded: MOCK_SIDECAR_KOKORO_LOADED,
    kokoroLoading: false,
    qwenLoaded: MOCK_SIDECAR_QWEN_LOADED,
    qwenLoading: false,
    qwenInstallState: MOCK_SIDECAR_QWEN_LOADED ? 'loaded' : MOCK_SIDECAR_QWEN_INSTALL_STATE,
    qwenPackageInstalled: MOCK_SIDECAR_QWEN_INSTALL_STATE !== 'not-installed',
    qwenWeightsPresent:
      MOCK_SIDECAR_QWEN_LOADED ||
      MOCK_SIDECAR_QWEN_INSTALL_STATE === 'ready' ||
      MOCK_SIDECAR_QWEN_INSTALL_STATE === 'loaded',
    /* Mocks pretend the 1.7B base is installed so the tier picker stays fully
       selectable under VITE_USE_MOCKS=true — no separate mock flag exists for
       the 1.7B download the way MOCK_SIDECAR_QWEN_INSTALL_STATE tracks the
       0.6B base. */
    qwenBase17WeightsPresent: true,
    whisperPackageInstalled: true,
    device:
      MOCK_SIDECAR_MODEL_LOADED || MOCK_SIDECAR_KOKORO_LOADED || MOCK_SIDECAR_QWEN_LOADED
        ? 'cuda'
        : null,
    ...seeded,
  };
}

/* #6319 — moves a seeded Whisper graphics card line to "installing". */
async function mockInstallWhisper(): Promise<void> {
  await wait(80);
  const seeded = (globalThis as unknown as { __SEED_SIDECAR_HEALTH__?: Partial<SidecarHealth> })
    .__SEED_SIDECAR_HEALTH__;
  if (!seeded?.whisperGpu) return;
  seeded.whisperGpu = {
    status: 'installing',
    message:
      'Downloading what Whisper needs to run on the graphics card (about 600 MB). Until it is done, Whisper runs on the CPU.',
  };
}

/* In-memory removed-model state for the mock path — flipped by mockRemoveModel
   so a Remove in the Model Manager round-trips visibly under VITE_USE_MOCKS. */
const MOCK_REMOVED_MODEL_IDS = new Set<string>();

/* fs-23 — static mock inventory so the Model Manager renders + e2e runs offline
   under VITE_USE_MOCKS=true. Kokoro present + loaded (the resident fallback),
   Qwen base present, Coqui present/installed (not loaded), Whisper absent, one
   resident Ollama analyzer model. Models removed via mockRemoveModel render as
   not-installed. */
async function mockGetModelInventory(): Promise<ModelInventoryResponse> {
  await wait(80);
  const applyRemoved = (item: ModelInventoryItem): ModelInventoryItem =>
    MOCK_REMOVED_MODEL_IDS.has(item.id)
      ? { ...item, present: false, loaded: false, sizeBytes: null, removable: false }
      : item;
  const items: ModelInventoryItem[] = [
    {
      id: 'kokoro',
      kind: 'tts',
      label: 'Kokoro v1',
      present: true,
      sizeBytes: 346_030_080,
      diskPath: 'server/tts-sidecar/voices/kokoro',
      loaded: MOCK_SIDECAR_KOKORO_LOADED,
      installState: MOCK_SIDECAR_KOKORO_LOADED ? 'loaded' : 'ready',
      tier: 'standard',
      isDefaultEngine: !MOCK_SIDECAR_QWEN_LOADED,
      isFallbackEngine: true,
      removable: true,
      updatable: true,
      integrity: 'verified',
    },
    {
      id: 'qwen-base',
      kind: 'tts',
      label: 'Qwen3-TTS Base (0.6B)',
      present: true,
      sizeBytes: 1_283_457_024,
      diskPath: '~/.cache/huggingface/hub/models--Qwen--Qwen3-TTS-12Hz-0.6B-Base',
      loaded: MOCK_SIDECAR_QWEN_LOADED,
      installState: MOCK_SIDECAR_QWEN_LOADED ? 'loaded' : 'ready',
      tier: 'standard',
      isDefaultEngine: MOCK_SIDECAR_QWEN_LOADED,
      isFallbackEngine: false,
      removable: true,
      updatable: true,
      integrity: 'unpinned',
    },
    {
      id: 'qwen-design',
      kind: 'tts',
      label: 'Qwen3-TTS VoiceDesign (1.7B)',
      present: true,
      sizeBytes: 3_623_878_656,
      diskPath: '~/.cache/huggingface/hub/models--Qwen--Qwen3-TTS-12Hz-1.7B-VoiceDesign',
      loaded: false,
      tier: 'standard',
      isDefaultEngine: false,
      isFallbackEngine: false,
      removable: true,
      updatable: true,
    },
    {
      id: 'coqui',
      kind: 'tts',
      label: 'Coqui XTTS v2',
      present: true,
      sizeBytes: 2_952_790_016,
      diskPath:
        'server/tts-sidecar/voices/coqui/tts/tts_models--multilingual--multi-dataset--xtts_v2',
      loaded: false,
      installState: 'ready',
      tier: 'secondary',
      isDefaultEngine: false,
      isFallbackEngine: false,
      removable: true,
      updatable: true,
    },
    {
      id: 'whisper',
      kind: 'asr',
      label: 'Whisper ASR (faster-whisper)',
      present: false,
      sizeBytes: null,
      diskPath: '~/.cache/huggingface/hub/models--Systran--faster-whisper-base',
      loaded: false,
      isDefaultEngine: false,
      isFallbackEngine: false,
      removable: false,
      updatable: true,
    },
    {
      id: 'ollama:qwen3.5:4b',
      kind: 'analyzer',
      label: 'qwen3.5:4b',
      present: true,
      sizeBytes: 2_600_000_000,
      diskPath: null,
      loaded: MOCK_OLLAMA_RESIDENT.has('qwen3.5:4b'),
      isDefaultEngine: true,
      isFallbackEngine: false,
      removable: true,
      updatable: true,
      keepAliveSeconds: 300,
      keepAliveIsOverride: false,
    },
    {
      id: 'ollama:llama3.1:8b',
      kind: 'analyzer',
      label: 'llama3.1:8b',
      present: true,
      sizeBytes: 4_700_000_000,
      diskPath: null,
      loaded: MOCK_OLLAMA_RESIDENT.has('llama3.1:8b'),
      isDefaultEngine: false,
      isFallbackEngine: false,
      removable: true,
      updatable: true,
      keepAliveSeconds: 300,
      keepAliveIsOverride: false,
    },
  ];
  return {
    ts: new Date().toISOString(),
    sidecarReachable: true,
    items: items.map(applyRemoved),
  };
}

/* fs-23 — mock removal. Honours the same guards the server enforces (loaded /
   default / fallback) so the confirm-modal warnings are exercisable offline,
   then marks the model removed so the next inventory poll shows it gone. */
async function mockRemoveModel(id: string): Promise<ModelRemovalResult> {
  await wait(60);
  if (id === 'kokoro') {
    return { ok: false, code: 'model-is-fallback', error: 'Kokoro is the fallback engine.' };
  }
  if (id === 'ollama:qwen3.5:4b' && MOCK_OLLAMA_RESIDENT.has('qwen3.5:4b')) {
    return { ok: false, code: 'model-loaded', error: 'qwen3.5:4b is loaded.' };
  }
  MOCK_REMOVED_MODEL_IDS.add(id);
  return { ok: true, id, removed: true, freedBytes: 1_283_457_024 };
}

/* In-memory model state for the mock path — flipped by mockLoadSidecar /
   mockUnloadSidecar so the in-app Load/Stop pill round-trips visibly under
   VITE_USE_MOCKS=true. Per-engine flags so the Kokoro pill can be exercised
   independently from Coqui in e2e tests. Kokoro defaults to `true` to mirror
   the real sidecar's eager-preload-at-startup behaviour. */
let MOCK_SIDECAR_MODEL_LOADED = false;
let MOCK_SIDECAR_KOKORO_LOADED = true;
/* Qwen starts unloaded under mocks — it's a button-driven bespoke engine
   like Coqui (no eager preload), so the Qwen pill begins at 'idle'. */
let MOCK_SIDECAR_QWEN_LOADED = false;
/* Mocks pretend Qwen IS installed ('ready') so the conditional default
   resolves to Qwen and the Qwen-default path is exercisable; tests that want
   the not-installed promo/warning stub getSidecarHealth directly. */
const MOCK_SIDECAR_QWEN_INSTALL_STATE: 'not-installed' | 'weights-missing' | 'ready' | 'loaded' =
  'ready';
/* Per-model residency for the mock analyzer rows so the Model Manager's
   Load/Stop pills round-trip independently under VITE_USE_MOCKS=true. Starts
   with the default model resident, mirroring the inventory's loaded:true. */
const MOCK_OLLAMA_RESIDENT = new Set<string>(['qwen3.5:4b']);

async function realLoadSidecar(
  opts: { engine?: 'coqui' | 'kokoro' | 'qwen'; model?: string } = {},
): Promise<ModelControlResult> {
  /* Default to Coqui when the caller omits `engine` — preserves back-compat
     with the original signature. The Kokoro / Qwen pills always pass
     `{ engine: 'kokoro' | 'qwen' }` explicitly. For the Qwen 1.7B-Base pill,
     `{ engine: 'qwen', model: '1.7b' }` routes the sidecar to the 1.7B loader. */
  const body: Record<string, string> = {};
  if (opts.engine) body.engine = opts.engine;
  if (opts.model) body.model = opts.model;
  const res = await fetch('/api/sidecar/load', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await res
    .json()
    .catch(() => ({ status: 'error', error: `HTTP ${res.status}` }))) as ModelControlResult;
}

async function realUnloadSidecar(
  opts: { engine?: 'coqui' | 'kokoro' | 'qwen'; model?: string } = {},
): Promise<ModelControlResult> {
  const body: Record<string, string> = {};
  if (opts.engine) body.engine = opts.engine;
  if (opts.model) body.model = opts.model;
  const res = await fetch('/api/sidecar/unload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await res
    .json()
    .catch(() => ({ status: 'error', error: `HTTP ${res.status}` }))) as ModelControlResult;
}

async function realLoadAnalyzer(opts: { model?: string } = {}): Promise<ModelControlResult> {
  const res = await fetch('/api/ollama/load', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts.model ? { model: opts.model } : {}),
  });
  return (await res
    .json()
    .catch(() => ({ status: 'error', error: `HTTP ${res.status}` }))) as ModelControlResult;
}

async function realUnloadAnalyzer(opts: { model?: string } = {}): Promise<ModelControlResult> {
  const res = await fetch('/api/ollama/unload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts.model ? { model: opts.model } : {}),
  });
  return (await res
    .json()
    .catch(() => ({ status: 'error', error: `HTTP ${res.status}` }))) as ModelControlResult;
}

async function realGetOllamaHealth(): Promise<OllamaHealth> {
  const res = await fetch('/api/ollama/health');
  if (!res.ok) {
    return { status: 'unreachable', url: '', error: `Ollama probe HTTP ${res.status}` };
  }
  return res.json();
}

async function mockLoadSidecar(
  opts: { engine?: 'coqui' | 'kokoro' | 'qwen'; model?: string } = {},
): Promise<ModelControlResult> {
  await wait(60);
  if (opts.engine === 'kokoro') {
    MOCK_SIDECAR_KOKORO_LOADED = true;
  } else if (opts.engine === 'qwen') {
    MOCK_SIDECAR_QWEN_LOADED = true;
  } else {
    MOCK_SIDECAR_MODEL_LOADED = true;
  }
  return { status: 'ready' };
}

async function mockUnloadSidecar(
  opts: { engine?: 'coqui' | 'kokoro' | 'qwen'; model?: string } = {},
): Promise<ModelControlResult> {
  await wait(40);
  if (opts.engine === 'kokoro') {
    MOCK_SIDECAR_KOKORO_LOADED = false;
  } else if (opts.engine === 'qwen') {
    MOCK_SIDECAR_QWEN_LOADED = false;
  } else {
    MOCK_SIDECAR_MODEL_LOADED = false;
  }
  return { status: 'idle' };
}

async function mockLoadAnalyzer(opts: { model?: string } = {}): Promise<ModelControlResult> {
  await wait(60);
  MOCK_OLLAMA_RESIDENT.add(opts.model ?? 'qwen3.5:4b');
  return { status: 'ready' };
}

async function mockUnloadAnalyzer(opts: { model?: string } = {}): Promise<ModelControlResult> {
  await wait(40);
  if (opts.model) MOCK_OLLAMA_RESIDENT.delete(opts.model);
  else MOCK_OLLAMA_RESIDENT.clear();
  return { status: 'unloaded' };
}

async function mockGetOllamaHealth(): Promise<OllamaHealth> {
  await wait(60);
  return {
    status: 'reachable',
    url: '(mock)',
    models: ['qwen3.5:4b', 'llama3.1:8b'],
    expectedModel: 'qwen3.5:4b',
    modelPulled: true,
    resident: Array.from(MOCK_OLLAMA_RESIDENT),
    modelResident: MOCK_OLLAMA_RESIDENT.has('qwen3.5:4b'),
    pullable: ['qwen3.5:4b', 'qwen3.5:9b', 'llama3.1:8b', 'llama3.2:3b', 'gemma3:4b', 'gemma-4-E4B-it-GGUF:UD-Q4_K_XL'],
  };
}

/* ── Per-book state.json auto-backup (srv-2) ────────────────────────────
   Real path round-trips through the /api/books/:bookId/backups routes
   (server/src/routes/backup.ts). Mock path keeps an in-memory per-book
   list seeded with a couple of fake snapshots so mock-mode / e2e never
   404s on the Account view's Restore picker. */
/* #7012 — a damaged row's id comes from its folder name and can be a healthy book's too,
   so its requests also say which row is meant (as realDeleteBook does). */
function damagedRowQuery(idFromFolder?: boolean, folder?: string): string {
  if (!idFromFolder) return '';
  return `?idFromFolder=1${folder === undefined ? '' : `&folder=${encodeURIComponent(folder)}`}`;
}

async function realListBookBackups(
  bookId: string,
  idFromFolder?: boolean,
  folder?: string,
): Promise<BackupSnapshot[]> {
  const res = await fetch(
    `/api/books/${encodeURIComponent(bookId)}/backups${damagedRowQuery(idFromFolder, folder)}`,
  );
  if (!res.ok) throw await apiErrorFromResponse(res, `Couldn't read the snapshots (${res.status}).`);
  const body = (await res.json()) as { backups: BackupSnapshot[] };
  return body.backups;
}

async function realBackupBookNow(bookId: string): Promise<{ file: string }> {
  const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/backups/now`, {
    method: 'POST',
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Backup failed (${res.status}).`);
  }
  return res.json();
}

async function realRestoreBookBackup(
  bookId: string,
  backupFile: string,
  idFromFolder?: boolean,
  folder?: string,
): Promise<{ bookId?: string }> {
  const url = `/api/books/${encodeURIComponent(bookId)}/backups/restore`;
  const res = await fetch(url + damagedRowQuery(idFromFolder, folder), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ backupFile }),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error ?? '';
    } catch {
      /* not json */
    }
    throw new Error(detail || `Restore failed (${res.status}).`);
  }
  /* A damaged book comes back under the snapshot's id. */
  const body = (await res.json().catch(() => ({}))) as { bookId?: string };
  return body.bookId ? { bookId: body.bookId } : {};
}

const MOCK_BACKUPS = new Map<string, BackupSnapshot[]>();

/* #7012 — the mock library's one damaged book. */
const MOCK_DAMAGED_SNAPSHOTS: BackupSnapshot[] = [
  { file: 'state.2026-06-02T08-00-00-000Z.json', sizeBytes: 4_100, createdAt: '2026-06-02T08:00:00.000Z' },
  { file: 'state.2026-05-26T08-00-00-000Z.json', sizeBytes: 3_900, createdAt: '2026-05-26T08:00:00.000Z' },
];

async function mockListBookBackups(
  bookId: string,
  idFromFolder?: boolean,
): Promise<BackupSnapshot[]> {
  await wait(40);
  if (idFromFolder) return bookId === MOCK_DAMAGED_ROW_ID ? [...MOCK_DAMAGED_SNAPSHOTS] : [];
  if (!MOCK_BACKUPS.has(bookId)) {
    const now = Date.now();
    MOCK_BACKUPS.set(bookId, [
      {
        file: 'state.2026-05-31T08-00-00-000Z.json',
        sizeBytes: 18_432,
        createdAt: new Date(now - 3_600_000).toISOString(),
      },
      {
        file: 'state.2026-05-30T08-00-00-000Z.json',
        sizeBytes: 17_980,
        createdAt: new Date(now - 90_000_000).toISOString(),
        otherImport: true,
      },
    ]);
  }
  return [...(MOCK_BACKUPS.get(bookId) ?? [])];
}

async function mockBackupBookNow(bookId: string): Promise<{ file: string }> {
  await wait(60);
  const file = `state.${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const list = MOCK_BACKUPS.get(bookId) ?? [];
  list.unshift({ file, sizeBytes: 18_500, createdAt: new Date().toISOString() });
  MOCK_BACKUPS.set(bookId, list);
  return { file };
}

async function mockRestoreBookBackup(
  bookId: string,
  _backupFile: string,
  idFromFolder?: boolean,
): Promise<{ bookId?: string }> {
  await wait(60);
  if (!idFromFolder || bookId !== MOCK_DAMAGED_ROW_ID) return {};
  mockDamagedBookRestored = true;
  const empty = emptyBookStateResponse(MOCK_RESTORED_BOOK_ID);
  MOCK_BOOK_STATES.set(MOCK_RESTORED_BOOK_ID, {
    ...empty,
    state: {
      ...empty.state,
      title: 'The Salt Ledger',
      author: 'Ellis Ward',
      series: 'Standalones',
      isStandalone: true,
      castConfirmed: true,
      chapters: [
        { id: 1, title: 'The First Entry', slug: '01-the-first-entry', duration: '21:10' },
        { id: 2, title: 'The Last Entry', slug: '02-the-last-entry', duration: '19:45' },
      ],
    },
    completedSlugs: ['01-the-first-entry', '02-the-last-entry'],
  });
  return { bookId: MOCK_RESTORED_BOOK_ID };
}

/* ── Advanced config (/api/config + /api/config/prompts) ──────────────── */

/* #2270 — the mock catalogue is now projected straight from the server
   registry with no hand-written exceptions: retiring the last two UI-only
   descriptors (one with no registry equivalent at all, the other
   superseded by the six real isPrompt knobs at registry.ts:1198-1248)
   also removed the two legacy groups ('tts', 'analyzer') that existed
   solely to host them. */
const MOCK_CONFIG_DESCRIPTORS: import('./types').KnobDescriptor[] = allKnobDescriptors();

/* #2270 review nit — copy rather than alias REGISTRY_GROUPS: no caller
   mutates MOCK_CONFIG_GROUPS today, but handing out the server registry's
   own array by reference means a future in-place mutation here would
   corrupt the real registry's GROUPS for every other consumer. */
const MOCK_CONFIG_GROUPS: import('./types').ConfigGroup[] = [...REGISTRY_GROUPS];

/* In-memory mock config store. Starts with default values; PUT/reset mutate it.
   Every knob's `effective` is derived from MOCK_CONFIG_DESCRIPTORS' `default`
   field so a descriptor default can't drift out of sync with its mock value. */
function deriveMockConfigDefaults(): import('./types').ConfigValues {
  return Object.fromEntries(
    MOCK_CONFIG_DESCRIPTORS.map((d) => [
      d.key,
      { key: d.key, effective: d.default, source: 'default' as const, locked: false, overridden: false },
    ]),
  );
}

const MOCK_CONFIG_VALUES: import('./types').ConfigValues = deriveMockConfigDefaults();

/* In-memory prompt store keyed by id. #2270 — seeded with a real registry
   isPrompt knob (prompt.castDetection, one of the six at
   registry.ts:1198-1248) rather than a retired UI-only fiction;
   text/defaultText stand in for the real prompt file's content (the
   registry's own `default` for this key is the skill file's path, not
   its content). */
const MOCK_PROMPTS = new Map<string, PromptState>([
  [
    'prompt.castDetection',
    {
      id: 'prompt.castDetection',
      text: 'Detect every speaking character introduced or recurring in this chapter.',
      isForked: false,
      defaultText: 'Detect every speaking character introduced or recurring in this chapter.',
    },
  ],
]);

export async function mockGetGpuDevices(): Promise<GpuDevicesResponse> {
  await wait(20);
  const seeded = (globalThis as unknown as { __SEED_GPU_DEVICES__?: GpuDevicesResponse })
    .__SEED_GPU_DEVICES__;
  if (seeded) return seeded;
  return {
    devices: [
      { uuid: 'GPU-0', idx: 0, name: 'RTX 4070 Laptop', total_mb: 8000, free_mb: 6000 },
      { uuid: 'GPU-1', idx: 1, name: 'RTX 5070 Ti', total_mb: 16000, free_mb: 14000 },
    ],
    cpu: true,
  };
}

/* #3084 — mock catalog derived from the mock settings' endpoints. Seeds (e2e):
   __SEED_ANALYZER_CATALOG__ (whole response), __SEED_ENDPOINT_MODELS__ (endpointId →
   model names), __SEED_ANALYZER_CAPABILITIES__ (modelId → Test record),
   __SEED_TEST_OUTCOME__ (schema outcome mockTestAnalyzerModel records). testPlan mirrors
   the server's plannedTestRequestCount: configured = the control + 1 when the configured level
   differs from the control's + 1 when the mode is not `off`; all = the control + one request per
   other testable level + the schema and json checks. The mock's configured level is the control's.
   Group statuses follow the contract: Gemini without a key is `fallback`. */
type MockCatalogSource = Pick<UserSettings, 'analyzerEndpoints' | 'analyzerCapabilitiesByModel' | 'apiKeyStatus' | 'analyzerExtraParamsByEngine'>;

/* The level a W3 request is sent at, and so the record key (server capabilities.ts →
   reasoning.ts defaultReasoningLevel, P7): Ollama sends think:false, Gemini and endpoints send nothing. */
function mockLevelKey(modelId: string): string {
  return engineForModelId(modelId) === 'local' ? 'off' : 'model-default';
}

function mockServerUrlFor(modelId: string, source: MockCatalogSource): string {
  const parsed = parseEndpointModelId(modelId);
  if (parsed) return source.analyzerEndpoints?.find((e) => e.id === parsed.endpointId)?.baseUrl ?? '';
  return modelId.includes(':') ? 'http://localhost:11434' : 'gemini';
}

export async function mockGetAnalyzerModels(_refresh = false, source: MockCatalogSource = MOCK_USER_SETTINGS): Promise<AnalyzerCatalog> {
  await wait(30);
  const g = globalThis as unknown as {
    __SEED_ANALYZER_CATALOG__?: AnalyzerCatalog;
    __SEED_ENDPOINT_MODELS__?: Record<string, string[]>;
    __SEED_ANALYZER_CAPABILITIES__?: Record<string, ModelCapabilityRecord>;
  };
  if (g.__SEED_ANALYZER_CATALOG__) return g.__SEED_ANALYZER_CATALOG__;
  const capabilities = { ...(source.analyzerCapabilitiesByModel ?? {}), ...(g.__SEED_ANALYZER_CAPABILITIES__ ?? {}) };
  const entry = (id: string, engine: AnalyzerCatalogEntry['engine'], model: string, mode: StructuredOutputMode, droppedIfSchema: string[], offered: readonly MockReasoningLevel[], shortMode?: StructuredOutputMode): AnalyzerCatalogEntry => {
    const serverUrl = mockServerUrlFor(id, source).replace(/\/+$/, '');
    const stored = capabilities[id];
    const record = stored && stored.serverUrl.replace(/\/+$/, '') === serverUrl ? stored : undefined;
    const dropped = mode === 'schema' ? droppedIfSchema : [];
    const level = mockLevelKey(id);
    /* The levels the Test probes besides the control's: Ollama tests all six (named ones included);
       Gemini and endpoints test what they offer, less `model-default`. */
    const otherTestableLevels = engine === 'local' ? 5 : offered.filter((l) => l !== 'model-default').length;
    const verdict = (m: StructuredOutputMode) => {
      const outcome = record?.structuredOutput[m]?.[level] ?? (m === 'off' && record?.control.ok ? 'accepted' : undefined);
      return outcome && record ? { outcome, outcomeTestedAt: record.testedAt } : {};
    };
    /* #6658 — the server's `auto` on a gemini- model: the short stage-2 reply has its own mode. */
    const shortReply = shortMode ? { mode: shortMode, label: structuredOutputLabel(shortMode, [], record, level), ...verdict(shortMode) } : undefined;
    const modeLabel = structuredOutputLabel(mode, dropped, record, level);
    return {
      id,
      label: model,
      ...(record ? { capability: record } : {}),
      engine,
      model,
      structuredOutput: {
        mode,
        dropped,
        label: shortReply && shortReply.outcome !== 'rejected' ? `${modeLabel} (short replies: ${shortReply.label})` : modeLabel,
        ...verdict(mode),
        ...(shortReply ? { shortReply } : {}),
      },
      testPlan: { configured: (mode === 'off' ? 1 : 2) + (shortMode ? 1 : 0), all: 1 + otherTestableLevels + 2, attempts: engine === 'local' ? 1 : 3 },
      offeredReasoningLevels: [...offered],
      requestControlLabelParts: requestControlsLabelParts(
        engine === 'local' ? 'ollama' : engine,
        engine === 'openai'
          ? source.analyzerEndpoints?.find((e) => e.id === parseEndpointModelId(id)?.endpointId)?.extraParams
          : (source.analyzerExtraParamsByEngine?.[engine === 'local' ? 'ollama' : 'gemini'] as Record<string, unknown> | undefined),
      ),
    };
  };
  return {
    groups: [
      { kind: 'ollama', id: 'ollama', label: 'Local Ollama', status: 'ok', models: [entry('qwen3.5:4b', 'local', 'qwen3.5:4b', 'schema', [], mockOllamaOffered('qwen3.5:4b', capabilities))] },
      source.apiKeyStatus === 'set'
        ? { kind: 'gemini', id: 'gemini', label: 'Gemini API', status: 'ok', models: [entry('gemini-3.5-flash-lite', 'gemini', 'gemini-3.5-flash-lite', 'json', [], MOCK_GEMINI_LEVELS['gemini-3.5-flash-lite'], 'schema')] }
        : { kind: 'gemini', id: 'gemini', label: 'Gemini API', status: 'fallback', models: [] },
      ...(source.analyzerEndpoints ?? []).map((e) => ({
        kind: 'endpoint' as const,
        id: e.id,
        label: e.name,
        status: 'ok' as const,
        models: (g.__SEED_ENDPOINT_MODELS__?.[e.id] ?? ['mock-model']).map((m) =>
          entry(endpointModelId(e.id, m), 'openai', m, e.structuredOutput ?? 'schema', [], MOCK_STYLE_LEVELS[e.reasoningStyle ?? 'not_controllable']),
        ),
      })),
    ],
  };
}

export async function mockTestAnalyzerModel(body: AnalyzerModelTestRequest): Promise<ModelCapabilityRecord> {
  await wait(60);
  const seeded = (globalThis as unknown as { __SEED_TEST_OUTCOME__?: 'enforced' | 'ignored' | 'rejected' }).__SEED_TEST_OUTCOME__ ?? 'enforced';
  const catalog = await mockGetAnalyzerModels(false);
  const configured = catalog.groups.flatMap((x) => x.models).find((m) => m.id === body.modelId)?.structuredOutput;
  const modes = configured ? [configured.mode, ...(configured.shortReply ? [configured.shortReply.mode] : [])] : (['schema'] as const);
  const level = mockLevelKey(body.modelId);
  const record: ModelCapabilityRecord = {
    serverUrl: mockServerUrlFor(body.modelId, MOCK_USER_SETTINGS),
    testedAt: new Date().toISOString(),
    control: { ok: true },
    structuredOutput:
      body.scope === 'all'
        ? { schema: { [level]: seeded }, json: { [level]: 'accepted' }, off: { [level]: 'accepted' } }
        : Object.fromEntries(modes.map((m) => [m, { [level]: m === 'schema' ? seeded : 'accepted' }])),
    reasoning: { [level]: 'accepted' },
  };
  Object.assign(MOCK_USER_SETTINGS, {
    analyzerCapabilitiesByModel: { ...(MOCK_USER_SETTINGS.analyzerCapabilitiesByModel ?? {}), [body.modelId]: record },
  });
  return record;
}

export async function mockPreviewAnalyzerEndpointModels(_body: AnalyzerEndpointModelsPreviewRequest): Promise<AnalyzerEndpointModelsPreview> {
  await wait(40);
  const seeded = (globalThis as unknown as { __SEED_ENDPOINT_PREVIEW__?: AnalyzerEndpointModelsPreview }).__SEED_ENDPOINT_PREVIEW__;
  return seeded ?? { status: 'ok', models: [{ model: 'mock-model', contextTokens: 32768 }], suggestedContextTokens: 32768 };
}

/* Plan 2 §2.4 — mocked analyzer device placement for the Advanced
   Configuration read-only row. */
export async function mockGetAnalyzerDevice(): Promise<AnalyzerDeviceResponse> {
  await wait(20);
  return { device: 'cuda' };
}

/* e2e seam: `?e2eAnalyzerGpuSplit=split|unavailable` forces specific GPU-split
   states in mock mode so Playwright specs can exercise the warning variants
   without relying on fixed mock data. Pure + exported so it's unit-tested
   directly. */
export function readE2eAnalyzerGpuSplitOverride(
  search: string,
): AnalyzerGpuSplitResponse | null {
  try {
    const override = new URLSearchParams(search).get('e2eAnalyzerGpuSplit');
    if (override === 'split') {
      return {
        reachable: true,
        split: true,
        deviceIndices: [0, 1],
        totalUsedMb: 5000,
        wouldFitSingleDevice: true,
        dataUnavailable: false,
      };
    }
    if (override === 'unavailable') {
      return {
        reachable: true,
        split: false,
        deviceIndices: [0],
        totalUsedMb: 4200,
        wouldFitSingleDevice: false,
        dataUnavailable: true,
      };
    }
  } catch {
    /* swallow — fall through to defaults */
  }
  return null;
}

/* #2367 Task 3 — mocked analyzer GPU-split placement for the Advanced
   Configuration warning line. Static non-split default baseline, matching
   this ticket's own acceptance fixture. Individual test cases override this
   per-test to exercise split/mismatch scenarios. */
export async function mockGetAnalyzerGpuSplit(): Promise<AnalyzerGpuSplitResponse> {
  await wait(20);
  const override = readE2eAnalyzerGpuSplitOverride(
    typeof window !== 'undefined' ? window.location.search : '',
  );
  if (override) return override;
  return {
    reachable: true,
    split: false,
    deviceIndices: [0],
    totalUsedMb: 4200,
    wouldFitSingleDevice: false,
    dataUnavailable: false,
  };
}

/** The mock config values as the server sends them: the persona engine's `auto` option carries the
    server-made label (#6222). */
function mockConfigValues(): ConfigValues {
  const key = 'analyzer.personaGeneration.engine';
  const auto = `Automatic: ${mockPersonaWriter().label ?? 'no model set up'}`;
  return {
    ...MOCK_CONFIG_VALUES,
    [key]: { ...MOCK_CONFIG_VALUES[key], analyzerEngine: { optionLabels: { auto } } },
  };
}

export async function mockGetConfig(): Promise<ConfigResponse> {
  await wait(40);
  return {
    groups: MOCK_CONFIG_GROUPS,
    descriptors: MOCK_CONFIG_DESCRIPTORS,
    values: {
      ...mockConfigValues(),
      ...((globalThis as unknown as { __SEED_CONFIG_VALUES__?: ConfigValues }).__SEED_CONFIG_VALUES__ ?? {}),
    },
    restartPending: false,
    cudaEnvShadow: false,
    // Mock mode has no real server/.env, so it never has anything to clean.
    envCleanupCandidates: [],
  };
}

/** Mock mode has nothing to clean (see mockGetConfig above), so this just
    matches the real endpoint's shape with an empty result. */
export async function mockCleanupEnvKnobs(): Promise<{ cleaned: string[] }> {
  await wait(40);
  return { cleaned: [] };
}

/* #2209 — mirrors the real PUT /api/config route's per-key pattern
   validation (server/src/config/registry.ts's `qa.asr.device` pattern,
   applied by resolver.ts's coerceAndValidate) so mock mode can exercise a
   genuine save rejection without inventing a fixture unrelated to real
   server behaviour — this is #2180's own "cuda1 typo" example, on the
   exact knob it names. Every other mock knob stays permissive. */
const MOCK_ASR_DEVICE_PATTERN = /^(cpu|auto|cuda|cuda:\d+)$/i;

/* #2209 review B4 — mirrors server/src/config/pair-rules.ts's
   ASR_DEVICE_COMPUTE_TYPE_RULE (CT2_SUPPORTED_COMPUTE_TYPES /
   ASR_COMPUTE_TYPE_SENTINELS / asrDeviceFamily / the check() message) so
   mock mode's Reset path can reject too — a reset never revalidates a
   per-key pattern (it always restores a key's own, trivially-valid
   default), so this cross-field rule is the ONLY way either the real or
   the mock reset route can fail at all. `api.config.test.ts` asserts this
   message is byte-identical to importing the real rule and calling it
   directly, not just similar. */
const MOCK_CT2_SUPPORTED_COMPUTE_TYPES: Record<'cpu' | 'cuda', readonly string[]> = {
  cpu: ['float32', 'int8', 'int8_float32'],
  cuda: ['bfloat16', 'float16', 'float32', 'int8', 'int8_bfloat16', 'int8_float16', 'int8_float32'],
};
const MOCK_ASR_COMPUTE_TYPE_SENTINELS = ['sidecar-default', 'auto', 'default'];

function mockAsrDeviceFamily(device: string): 'cpu' | 'cuda' {
  return device.trim().toLowerCase().startsWith('cuda') ? 'cuda' : 'cpu';
}

/** The RESULTING effective qa.asr.device/qa.asr.computeType pair — `overrides`
    supplies whichever of the two a patch/reset touches, the current mock
    store supplies the other — mirrors the real route's "patch value where
    touched, else already-in-effect value" pass 2 (config.ts:121-129). Returns
    the pair-rule's error string when unsupported, else null. Only called
    when the caller has already checked at least one of the two keys is
    actually touched (mirrors config.ts:120/180's own guard). */
function mockAsrPairError(
  overrides: Partial<Record<'qa.asr.device' | 'qa.asr.computeType', number | boolean | string>>,
): string | null {
  const device = String(
    'qa.asr.device' in overrides
      ? overrides['qa.asr.device']
      : MOCK_CONFIG_VALUES['qa.asr.device']?.effective,
  );
  const computeType = String(
    'qa.asr.computeType' in overrides
      ? overrides['qa.asr.computeType']
      : MOCK_CONFIG_VALUES['qa.asr.computeType']?.effective,
  );
  if (MOCK_ASR_COMPUTE_TYPE_SENTINELS.includes(computeType)) return null;
  const family = mockAsrDeviceFamily(device);
  const supported = MOCK_CT2_SUPPORTED_COMPUTE_TYPES[family];
  if (supported.includes(computeType)) return null;
  return (
    `qa.asr.device=${device} + qa.asr.computeType=${computeType} is an unsupported pair — `
    + `${computeType} is not available on ${family === 'cuda' ? 'a cuda' : 'a cpu (or auto)'} device. `
    + `Supported compute types here: ${supported.join(', ')} `
    + `(or the sentinels: ${MOCK_ASR_COMPUTE_TYPE_SENTINELS.join(', ')}).`
  );
}

/* #2209 review B1 — matches realPutConfig/realResetConfig's shared
   thrown shape exactly (`Config ${action} failed (${status}): ${bodyText}`,
   built by configApiErrorMessage further below in this file), where
   bodyText is the server's `{ error }` JSON body verbatim — so
   describeConfigSaveError (components/settings/override-row.tsx) parses a
   mock-mode rejection identically to a real one, on EITHER verb. Before
   this review round, the mock (and the real PUT throw site) only ever
   said "update", so a rejected Reset's wrapper text never matched
   describeConfigSaveError's regex and rendered raw. */
function mockConfigErrorMessage(action: string, status: number, error: string): string {
  return `Config ${action} failed (${status}): ${JSON.stringify({ error })}`;
}

export async function mockPutConfig(
  patch: Record<string, number | boolean | string>,
): Promise<{ ok: boolean; applied: string[]; values: ConfigValues }> {
  await wait(30);
  // Pass 1 (mirrors the real route): validate the whole patch before
  // writing anything, so a rejected key can't leave an earlier key in the
  // same patch already applied.
  const asrDevice = patch['qa.asr.device'];
  if (typeof asrDevice === 'string' && !MOCK_ASR_DEVICE_PATTERN.test(asrDevice.trim())) {
    throw new Error(
      mockConfigErrorMessage(
        'update',
        400,
        `qa.asr.device: does not match the required shape (${MOCK_ASR_DEVICE_PATTERN.source})`,
      ),
    );
  }
  // Pass 2 (mirrors the real route's cross-field pass): only runs when the
  // patch actually touches one of the pair-rule's keys.
  if ('qa.asr.device' in patch || 'qa.asr.computeType' in patch) {
    const pairError = mockAsrPairError(patch);
    if (pairError) throw new Error(mockConfigErrorMessage('update', 400, pairError));
  }
  const applied: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (key in MOCK_CONFIG_VALUES) {
      // #2209 review — mirrors resolver.ts's coerceAndValidate: a
      // pattern-validated knob persists the TRIMMED form, not the raw
      // input (a match is checked against `s.trim()` above, but this
      // loop used to write back the untrimmed `value` regardless, so a
      // padded '  cuda:1  ' would validate and then round-trip its
      // whitespace into the mock store — a real divergence from the real
      // server, which explicitly avoids exactly that, per its own
      // comment citing independent-review finding F4 on PR #2205).
      // qa.asr.device is the only mock knob with a pattern; every other
      // key is persisted byte-for-byte as sent, same as before.
      const persisted = key === 'qa.asr.device' && typeof value === 'string' ? value.trim() : value;
      MOCK_CONFIG_VALUES[key] = {
        ...MOCK_CONFIG_VALUES[key],
        effective: persisted,
        source: 'override',
        overridden: true,
      };
      applied.push(key);
    }
  }
  return { ok: true, applied, values: mockConfigValues() };
}

export async function mockResetConfig(body: {
  keys?: string[];
  group?: string;
  all?: boolean;
}): Promise<{ ok: boolean; values: ConfigValues }> {
  await wait(30);
  const keysToReset: string[] = body.all
    ? Object.keys(MOCK_CONFIG_VALUES)
    : body.keys
      ? body.keys
      : body.group
        ? MOCK_CONFIG_DESCRIPTORS.filter((d) => d.group === body.group).map((d) => d.key)
        : [];
  // #2209 review B4 — mirrors the real reset route's own cross-field pass
  // (config.ts:178-192): a clearing key resolves to its DEFAULT (not its
  // current effective value), the other pair-rule key keeps whatever's
  // already in effect. Runs before anything is actually cleared below.
  const clearing = new Set(keysToReset);
  if (clearing.has('qa.asr.device') || clearing.has('qa.asr.computeType')) {
    const resetOverrides: Partial<Record<'qa.asr.device' | 'qa.asr.computeType', number | boolean | string>> = {};
    for (const k of ['qa.asr.device', 'qa.asr.computeType'] as const) {
      if (clearing.has(k)) {
        const d = MOCK_CONFIG_DESCRIPTORS.find((x) => x.key === k);
        if (d) resetOverrides[k] = d.default;
      }
    }
    const pairError = mockAsrPairError(resetOverrides);
    if (pairError) throw new Error(mockConfigErrorMessage('reset', 400, pairError));
  }
  for (const key of keysToReset) {
    const descriptor = MOCK_CONFIG_DESCRIPTORS.find((d) => d.key === key);
    if (descriptor && key in MOCK_CONFIG_VALUES) {
      MOCK_CONFIG_VALUES[key] = {
        key,
        effective: descriptor.default,
        source: 'default',
        locked: false,
        overridden: false,
      };
    }
  }
  return { ok: true, values: mockConfigValues() };
}

export async function mockGetPrompt(id: string): Promise<PromptState> {
  await wait(30);
  const existing = MOCK_PROMPTS.get(id);
  if (existing) return { ...existing };
  const defaultText = `Default prompt for ${id}`;
  return { id, text: defaultText, isForked: false, defaultText };
}

export async function mockPutPrompt(id: string, text: string): Promise<PromptState> {
  await wait(30);
  const existing = MOCK_PROMPTS.get(id);
  const defaultText = existing?.defaultText ?? `Default prompt for ${id}`;
  const updated: PromptState = { id, text, isForked: text !== defaultText, defaultText };
  MOCK_PROMPTS.set(id, updated);
  return { ...updated };
}

export async function mockResetPrompt(id: string): Promise<PromptState> {
  await wait(30);
  const existing = MOCK_PROMPTS.get(id);
  const defaultText = existing?.defaultText ?? `Default prompt for ${id}`;
  const reset: PromptState = { id, text: defaultText, isForked: false, defaultText };
  MOCK_PROMPTS.set(id, reset);
  return { ...reset };
}

export async function mockRestartSidecar(): Promise<{ ok: boolean; error?: string }> {
  await wait(60);
  return { ok: true };
}

/* Test helper — reset the mock config store to its initial defaults. */
export function _resetMockConfig(): void {
  Object.assign(MOCK_CONFIG_VALUES, deriveMockConfigDefaults());
  MOCK_PROMPTS.set('prompt.castDetection', {
    id: 'prompt.castDetection',
    text: 'Detect every speaking character introduced or recurring in this chapter.',
    isForked: false,
    defaultText: 'Detect every speaking character introduced or recurring in this chapter.',
  });
}

async function realGetGpuDevices(): Promise<GpuDevicesResponse> {
  const res = await fetch('/api/gpu/devices');
  if (!res.ok)
    throw new Error(`GPU device fetch failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

/* Plan 2 §2.4 — real analyzer device placement, backing the Advanced
   Configuration read-only row. */
async function realGetAnalyzerDevice(): Promise<AnalyzerDeviceResponse> {
  const res = await fetch('/api/ollama/device');
  if (!res.ok)
    throw new Error(
      `Analyzer device fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* #2367 Task 3 — real analyzer GPU-split placement, backing the Advanced
   Configuration warning line. */
async function realGetAnalyzerGpuSplit(): Promise<AnalyzerGpuSplitResponse> {
  const res = await fetch('/api/ollama/gpu-split');
  if (!res.ok)
    throw new Error(
      `Analyzer GPU-split fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* Real implementations for /api/config and /api/config/prompts. */

/* #2209 review B1 — ONE shared wrapper-string constructor for every
   /api/config throw site below, so the wording structurally cannot
   diverge per-verb the way it already had: realPutConfig independently
   hand-wrote "Config update failed" and realResetConfig hand-wrote
   "Config reset failed", and describeConfigSaveError
   (components/settings/override-row.tsx) only ever matched the first —
   so every rejected Revert/Reset (resetKnob/resetGroup/resetAllConfig,
   all routed through api.resetConfig) rendered this raw wrapper text
   instead of the server's own message. `action` is a single word
   ('fetch'/'update'/'reset') describing which verb failed; the mock
   implementations above build the identical shape via
   mockConfigErrorMessage so a mock-mode rejection parses the same way a
   real one does. Exported so tests can drive a real throw site against a
   mocked `fetch` and assert against the Error it ACTUALLY throws, rather
   than hand-writing the wire string the parser is supposed to match. */
export async function configApiErrorMessage(action: string, res: Response): Promise<string> {
  return `Config ${action} failed (${res.status}): ${(await res.text()) || res.statusText}`;
}

export async function realGetConfig(): Promise<ConfigResponse> {
  const res = await fetch('/api/config');
  if (!res.ok) throw new Error(await configApiErrorMessage('fetch', res));
  return res.json();
}

export async function realPutConfig(
  patch: Record<string, number | boolean | string>,
): Promise<{ ok: boolean; applied: string[]; values: ConfigValues }> {
  const res = await fetch('/api/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(await configApiErrorMessage('update', res));
  return res.json();
}

export async function realResetConfig(body: {
  keys?: string[];
  group?: string;
  all?: boolean;
}): Promise<{ ok: boolean; values: ConfigValues }> {
  const res = await fetch('/api/config/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await configApiErrorMessage('reset', res));
  return res.json();
}

export async function realCleanupEnvKnobs(): Promise<{ cleaned: string[] }> {
  const res = await fetch('/api/config/env-cleanup', { method: 'POST' });
  if (!res.ok) throw new Error(await configApiErrorMessage('env-cleanup', res));
  return res.json();
}

async function realGetPrompt(id: string): Promise<PromptState> {
  const res = await fetch(`/api/config/prompts/${encodeURIComponent(id)}`);
  if (!res.ok)
    throw new Error(`Prompt fetch failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

async function realPutPrompt(id: string, text: string): Promise<PromptState> {
  const res = await fetch(`/api/config/prompts/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok)
    throw new Error(
      `Prompt update failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realResetPrompt(id: string): Promise<PromptState> {
  const res = await fetch(`/api/config/prompts/${encodeURIComponent(id)}/reset`, {
    method: 'POST',
  });
  if (!res.ok)
    throw new Error(`Prompt reset failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

/* #2348 review Minor finding N7 — this function surfaces the server's own
   error text (the parsed `error` field, or the raw wrapper body as a
   fallback) with no length cap; a pathological body renders raw into the
   UI (measured: 40,056 chars) via either caller (blocker-fix-action.tsx's
   `error` state or advanced.tsx's `restartFailureMessage` toast).
   describeConfigSaveError's sibling /api/config path already caps this
   exact input class at 500 chars via
   MAX_SAVE_ERROR_MESSAGE_LENGTH/finalizeSaveErrorMessage
   (components/settings/override-row.tsx) — mirror that cap here, same
   value and same truncation shape, rather than inventing a second one. */
const MAX_RESTART_ERROR_MESSAGE_LENGTH = 500;
function capRestartErrorMessage(message: string): string {
  return message.length > MAX_RESTART_ERROR_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_RESTART_ERROR_MESSAGE_LENGTH)}…`
    : message;
}

/* #2348 review BLOCKING finding — every failure branch of POST
   /api/sidecar/restart (server/src/routes/sidecar-health.ts) answers 409 or
   503 with a populated `{ ok: false, error: "<human sentence>" }` body; there
   is no 200-with-ok:false branch. Throwing the raw
   `Sidecar restart failed (${status}): ${text}` wrapper — the same shape
   configApiErrorMessage uses for /api/config — buried that sentence behind
   a JSON blob for both callers of this wrapper (blocker-fix-action.tsx's
   fix button and advanced.tsx's Settings restart button, #2221). Prefer the
   server's own `error` string when the body parses as JSON and carries one;
   fall back to the wrapper text only when the body is absent, isn't JSON
   (e.g. a proxy's HTML error page), or has no usable `error` field. */
async function realRestartSidecar(): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch('/api/sidecar/restart', { method: 'POST' });
  if (!res.ok) {
    const text = await res.text();
    let parsedError: string | undefined;
    try {
      const body = JSON.parse(text) as { error?: unknown };
      if (typeof body.error === 'string' && body.error) parsedError = body.error;
    } catch {
      /* not JSON (e.g. a proxy's HTML error page) — fall back below */
    }
    throw new Error(
      capRestartErrorMessage(
        parsedError ?? `Sidecar restart failed (${res.status}): ${text || res.statusText}`,
      ),
    );
  }
  return res.json();
}

/* ── voice library (fs-38 Wave 1, Task 12) ───────────────────────────────
   Book-independent voice library ("My voices") — distinct from
   getVoices/VoiceLibraryResponse above, which derives its list from
   confirmed casts. See api-types.ts's listVoiceLibrary operation doc. */

export type VoiceLibraryEntry = ApiComponents['schemas']['VoiceLibraryEntry'];
export type CloneSampleCandidate = ApiComponents['schemas']['CloneSampleCandidate'];
export type CloneVoiceBody = ApiComponents['schemas']['CloneVoiceRequest'];
export interface VoiceLibraryUsageEntry {
  bookId: string;
  bookTitle: string;
  characterId: string;
  characterName: string;
  /** Set when the book uses a saved copy of the deleted clone (#4952). */
  viaCopy?: { voiceUuid: string; name: string };
  /** Set when the character has no such voice of her own and plays it through her
      link to this one (#6610). */
  viaLink?: { bookId: string; characterId: string };
}
/** Who uses the voice. A yes sends `usageDigest` back; `listChanged` when the list is
    no longer the one that was answered (#6610). */
export interface VoiceLibraryUsageReport {
  usage: VoiceLibraryUsageEntry[];
  usageDigest: string;
  listChanged?: boolean;
}
export interface VoiceLibraryPatch {
  name?: string;
  tags?: string[];
  pinned?: boolean;
  persona?: string;
  /** Plan 276 Decision 6 — the "Add transcript" cast-time-gate CTA. Rejected
      server-side unless the entry is `provenance: 'cloned'` and carries a
      `master` clip. Reuses `MAX_CLONE_TRANSCRIPT_CHARS` (same cap as the
      clone wizard). A non-empty value also clears a `failed` qwen slot —
      see `routes/voice-library.ts`'s PATCH handler for the full write. */
  transcript?: string;
}
/* fs-38 Wave 3c — DELETE /api/voice-library/:voiceUuid no longer always
   erases. When the artifact purge leaves anything behind, the route KEEPS the
   manifest entry (the consent gates key off it — dropping it would leave the
   surviving artifact less gated than before the delete) and answers
   `deleted: false` + `artifactPurgeIncomplete`. So `deleted` is a real
   boolean, not the `enum: [true]` the contract used to pin; see the
   openapi.yaml description on that response. */
export interface VoiceLibraryDeleteResult {
  deleted: boolean;
  artifactPurgeIncomplete?: boolean;
  artifactPurgeFailedPaths?: string[];
}
/* fs-38 Wave 3c GATE 1 [F1] — the assign response now names the engine slots
   the server ACTUALLY persisted. `qwen` is always written; `coqui` only when
   the entry is clone-capable there too. Callers that mirror an assign into
   local state must reconcile against this, never against the engine they
   asked for. Both shapes are pinned to the generated OpenAPI types so the
   client can't drift from the contract. */
export type CloneEngineSlot =
  ApiPaths['/api/voice-library/{voiceUuid}/assign']['post']['responses']['200']['content']['application/json']['written'][number];
export type AssignLibraryVoiceResult =
  ApiPaths['/api/voice-library/{voiceUuid}/assign']['post']['responses']['200']['content']['application/json'];
type AssignLibraryVoicePost = ApiPaths['/api/voice-library/{voiceUuid}/assign']['post'];
export type AssignLibraryVoiceBody = Omit<
  AssignLibraryVoicePost['requestBody']['content']['application/json'],
  'modelKey'
> & { modelKey?: TtsModelKey };
export type AssignLibraryVoiceConfirm = NonNullable<AssignLibraryVoiceBody['confirm']>;
/* #4948 — what the assign route's 409 carries besides its sentence; the real and
   mock calls put these on the Error they throw. */
export type AssignLibraryVoiceRefusal =
  AssignLibraryVoicePost['responses'][409]['content']['application/json'];
export type UnassignLibraryVoiceResult =
  ApiPaths['/api/voice-library/{voiceUuid}/assign']['delete']['responses']['200']['content']['application/json'];

async function realListVoiceLibrary(): Promise<{ voices: VoiceLibraryEntry[] }> {
  const res = await fetch('/api/voice-library');
  if (!res.ok)
    throw new Error(
      `Voice library list fetch failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realPatchVoiceLibrary(
  voiceUuid: string,
  patch: VoiceLibraryPatch,
): Promise<VoiceLibraryEntry> {
  const res = await fetch(`/api/voice-library/${encodeURIComponent(voiceUuid)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok)
    throw new Error(
      `Voice library update failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/** Plan 276 Decision 7 — the "Retry derive" cast-time-gate CTA. Deletes the
    given engine's slot key on the server (never rewrites its `status`; see
    `routes/voice-library.ts`'s retry-route doc comment for why), so the
    NEXT `cloneReadiness` check re-evaluates the underlying cause instead of
    reporting `derive-failed` forever. No-op (200, entry unchanged) when the
    slot isn't `failed`. */
async function realRetryCloneEngine(
  voiceUuid: string,
  engine: CloneEngineSlot,
): Promise<VoiceLibraryEntry> {
  const res = await fetch(
    `/api/voice-library/${encodeURIComponent(voiceUuid)}/engines/${encodeURIComponent(engine)}/retry`,
    { method: 'POST' },
  );
  if (!res.ok)
    throw new Error((await failureSentence(res)) ?? `Voice engine retry failed (${res.status}).`);
  return res.json();
}

/* #5426: the delete route's transient `{ error, code: 'scan_blind' }` 409 (a
   library folder could not be listed, so usage could not be proven). Thrown
   rather than returned so it is never mistaken for the `{ usage }` consent
   409; `message` is the server's own retry sentence. */
export class VoiceLibraryScanBlindError extends Error {
  readonly status = 409;
  readonly code = 'scan_blind' as const;
  constructor(message: string) {
    super(message);
    this.name = 'VoiceLibraryScanBlindError';
  }
}

async function realDeleteVoiceLibrary(
  voiceUuid: string,
  opts?: { confirm?: boolean; usageDigest?: string },
): Promise<VoiceLibraryDeleteResult | VoiceLibraryUsageReport> {
  const yes = { confirm: '1', ...(opts?.usageDigest ? { usageDigest: opts.usageDigest } : {}) };
  const qs = opts?.confirm ? `?${new URLSearchParams(yes)}` : '';
  const res = await fetch(`/api/voice-library/${encodeURIComponent(voiceUuid)}${qs}`, {
    method: 'DELETE',
  });
  if (res.status === 409) {
    const body = await res.json();
    if (body?.code === 'scan_blind') throw new VoiceLibraryScanBlindError(body.error);
    return body;
  }
  if (!res.ok) {
    const failure = new Error(
      (await failureSentence(res)) ?? 'The voice could not be deleted. Try again.',
    );
    /* #6857 — 404: already gone. The delete flow tells it by this code. */
    throw res.status === 404 ? Object.assign(failure, { code: 'not_found' }) : failure;
  }
  return res.json();
}

async function realDesignLibraryVoice(body: {
  name: string;
  persona: string;
  languageCode?: string;
  modelKey?: TtsModelKey;
}): Promise<{ entry: VoiceLibraryEntry; previewUrl: string }> {
  const res = await fetch('/api/voice-library/design', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok)
    throw new Error((await failureSentence(res)) ?? `Voice library design failed (${res.status}).`);
  return res.json();
}

async function realRedesignLibraryVoice(
  voiceUuid: string,
  body: { persona: string; modelKey?: TtsModelKey },
): Promise<{ previewUrl: string }> {
  const res = await fetch(`/api/voice-library/${encodeURIComponent(voiceUuid)}/redesign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok)
    throw new Error((await failureSentence(res)) ?? `Voice library redesign failed (${res.status}).`);
  return res.json();
}

async function realPromoteLibraryRedesign(
  voiceUuid: string,
  body?: { persona?: string },
): Promise<VoiceLibraryEntry> {
  const res = await fetch(
    `/api/voice-library/${encodeURIComponent(voiceUuid)}/redesign/promote`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    },
  );
  if (!res.ok)
    throw new Error(
      `Voice library redesign promote failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realDiscardLibraryRedesign(voiceUuid: string): Promise<VoiceLibraryEntry> {
  const res = await fetch(
    `/api/voice-library/${encodeURIComponent(voiceUuid)}/redesign/discard`,
    { method: 'POST' },
  );
  if (!res.ok)
    throw new Error(
      `Voice library redesign discard failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realPromoteToLibrary(body: {
  bookId: string;
  characterId: string;
  name: string;
}): Promise<VoiceLibraryEntry> {
  const res = await fetch('/api/voice-library/promote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  /* The server's cloned-source 403 and unreadable-source 503 carry a curated
     `{ error }` sentence — surface just that, like realAssignLibraryVoice's 409
     below. */
  if (res.status === 403 || res.status === 503) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as { error?: string }).error || 'Voice library promote failed.');
  }
  if (!res.ok)
    throw new Error(
      `Voice library promote failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

async function realAssignLibraryVoice(
  voiceUuid: string,
  body: AssignLibraryVoiceBody,
): Promise<AssignLibraryVoiceResult> {
  const res = await fetch(`/api/voice-library/${encodeURIComponent(voiceUuid)}/assign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  /* I-3 (fix wave 2 review) — the server's wrong-engine 409 carries a
     specific, actionable message (`{ error: '...' }`); surface just that
     message instead of the generic "assign failed (409): {raw json}" the
     fallback below would produce, matching realDeleteVoiceLibrary's 409
     handling above. */
  if (res.status === 409) {
    const err = (await res.json().catch(() => ({}))) as Partial<AssignLibraryVoiceRefusal>;
    const { code, needs, engine, seriesBooks, seriesDigest, listChanged, picked } = err;
    const { lastVoice, lastVoiceBySeries, books, unreadable } = err;
    throw Object.assign(new Error(err.error || 'Voice library assign failed.'), {
      code,
      needs,
      engine,
      seriesBooks,
      seriesDigest,
      listChanged,
      picked,
      lastVoice,
      lastVoiceBySeries,
      books,
      unreadable,
    });
  }
  if (!res.ok)
    throw new Error((await failureSentence(res)) ?? `Voice library assign failed (${res.status}).`);
  return res.json();
}

/* GATE 1, owner-decided — the explicit "Remove voice" affordance's wire call.
   Query params (not a DELETE body) to match this file's other DELETE callers
   and the route's own `?confirm=1` convention. */
async function realUnassignLibraryVoice(
  voiceUuid: string,
  args: { bookId: string; characterId: string },
): Promise<UnassignLibraryVoiceResult> {
  const qs = new URLSearchParams({ bookId: args.bookId, characterId: args.characterId });
  const res = await fetch(
    `/api/voice-library/${encodeURIComponent(voiceUuid)}/assign?${qs.toString()}`,
    { method: 'DELETE' },
  );
  if (!res.ok)
    throw new Error(
      `Voice library unassign failed (${res.status}): ${(await res.text()) || res.statusText}`,
    );
  return res.json();
}

/* #5000 — the sentence a failed response carries, for showing on its own: the
   JSON body's `message` (cast-view routes) or `error` (voice-library routes), or
   a short plain-text body. Empty bodies, markup, long dumps and JSON without
   either field yield undefined, so the caller shows its generic text — and the
   raw body is logged then, as apiErrorFromResponse does (#2278 round 4,
   Finding 9), so a gateway fault still leaves a diagnostic. */
async function failureSentence(res: Response): Promise<string | undefined> {
  const text = (await res.text().catch(() => '')).trim();
  let sentence: string | undefined;
  try {
    const body = JSON.parse(text) as { message?: unknown; error?: unknown } | null;
    sentence = [body?.message, body?.error].find(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
  } catch {
    sentence = text && text.length <= 200 && !/^[<{[]/.test(text) ? text : undefined;
  }
  if (sentence === undefined) {
    console.error(
      `Request failed (${res.status})${text ? `: ${text.slice(0, 500)}` : ` ${res.statusText}`}`,
    );
  }
  return sentence;
}

async function realSampleLibraryVoice(
  voiceUuid: string,
  opts?: { modelKey?: TtsModelKey },
): Promise<{ url: string }> {
  const res = await fetch(`/api/voice-library/${encodeURIComponent(voiceUuid)}/sample`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelKey: opts?.modelKey }),
  });
  if (!res.ok)
    throw new Error((await failureSentence(res)) ?? `Voice library sample failed (${res.status}).`);
  return res.json();
}

async function realCloneVoiceSample(form: FormData): Promise<CloneSampleCandidate> {
  const res = await fetch('/api/voice-library/clone-sample', { method: 'POST', body: form });
  if (!res.ok)
    throw new Error((await failureSentence(res)) ?? `Clone sample failed (${res.status}).`);
  return res.json();
}

async function realCloneVoice(body: CloneVoiceBody): Promise<VoiceLibraryEntry> {
  const res = await fetch('/api/voice-library/clone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok)
    throw new Error((await failureSentence(res)) ?? `Voice clone failed (${res.status}).`);
  return res.json();
}

async function realRevokeVoiceLibraryEntry(voiceUuid: string): Promise<VoiceLibraryEntry> {
  const res = await fetch(`/api/voice-library/${encodeURIComponent(voiceUuid)}/revoke`, {
    method: 'POST',
  });
  if (!res.ok)
    throw new Error(`Revoke failed (${res.status}): ${(await res.text()) || res.statusText}`);
  return res.json();
}

/* In-memory mock backing store, seeded from ../mocks/voice-library.ts.
   Exported so api.voice-library.test.ts can exercise the mock pair
   directly — the api module locks USE_MOCKS at import time, mirroring
   mockGetBookState/_resetMockBookStates above. */
/* #4864 — under VITE_DEMO_CAPTURE the store seeds from the Hollow Tide
   library instead (the author's cloned voice beside the series' designed
   ones), so the marketing My-voices / clone shots read as one fictional
   library rather than the generic test fixtures. */
const MOCK_VOICE_LIBRARY_SEED: VoiceLibraryEntry[] = DEMO_CAPTURE
  ? HOLLOW_TIDE_VOICE_LIBRARY
  : MOCK_VOICE_LIBRARY_ENTRIES;

let mockVoiceLibraryEntries: VoiceLibraryEntry[] = MOCK_VOICE_LIBRARY_SEED.map((e) => ({
  ...e,
}));

export function _resetMockVoiceLibrary(): void {
  mockVoiceLibraryEntries = MOCK_VOICE_LIBRARY_SEED.map((e) => ({ ...e }));
}

/* e2e test-only escape hatch (plan 276) — mock mode's public API surface
   cannot produce a cloned entry that has never derived on an engine, or one
   with a blank transcript: `mockCloneVoice` unconditionally stamps
   `engines.qwen.status: 'ready'` and always fills a transcript (falling
   back to the canned Whisper string). Merges `patch` onto the REAL entry
   IN PLACE (top-level shallow merge, same shape `mockPatchVoiceLibrary`
   already applies) so a later PATCH/retry against the same voiceUuid keeps
   resolving against a real, still-tracked entry rather than a redux-only
   simulation. Wired to `window.__mockVoiceLibrary` in main.tsx, same DEV/e2e
   gate as `__mockQueue`. Throws on an unknown voiceUuid — same posture as
   every other mock mutator here. */
export function _overrideMockVoiceLibraryEntry(
  voiceUuid: string,
  patch: Partial<VoiceLibraryEntry>,
): void {
  const idx = mockVoiceLibraryEntries.findIndex((e) => e.voiceUuid === voiceUuid);
  if (idx === -1) throw new Error(`No voice-library entry "${voiceUuid}".`);
  mockVoiceLibraryEntries = [
    ...mockVoiceLibraryEntries.slice(0, idx),
    { ...mockVoiceLibraryEntries[idx], ...patch },
    ...mockVoiceLibraryEntries.slice(idx + 1),
  ];
}

function sortMockVoiceLibrary(entries: VoiceLibraryEntry[]): VoiceLibraryEntry[] {
  return [...entries].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });
}

export async function mockListVoiceLibrary(): Promise<{ voices: VoiceLibraryEntry[] }> {
  await wait(60);
  return { voices: sortMockVoiceLibrary(mockVoiceLibraryEntries) };
}

export async function mockPatchVoiceLibrary(
  voiceUuid: string,
  patch: VoiceLibraryPatch,
): Promise<VoiceLibraryEntry> {
  await wait(60);
  const idx = mockVoiceLibraryEntries.findIndex((e) => e.voiceUuid === voiceUuid);
  if (idx === -1) throw new Error(`No voice-library entry "${voiceUuid}".`);
  const existing = mockVoiceLibraryEntries[idx];
  let updated: VoiceLibraryEntry = {
    ...existing,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
    ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
    ...(patch.persona !== undefined ? { persona: patch.persona } : {}),
    updatedAt: new Date().toISOString(),
  };
  /* Plan 276 Decision 6 — mirrors `routes/voice-library.ts`'s PATCH handler.
     `transcript` is NOT a top-level `VoiceLibraryEntry` field (unlike
     name/tags/pinned/persona above), so it can never be handled by a
     generic `...patch` spread — it writes into `master.transcript` (plus
     the second persisted copy, `sampleTranscript`) and invalidates the
     stale language stamps rather than the qwen `.pt`, which is acoustic,
     not lexical. */
  if (patch.transcript !== undefined) {
    if (existing.provenance !== 'cloned' || !existing.master) {
      throw new Error(
        'Voice library update failed (400): {"error":"`transcript` can only be set on a cloned voice with a master clip."}',
      );
    }
    if (patch.transcript.length > MAX_CLONE_TRANSCRIPT_CHARS) {
      throw new Error(
        `Voice library update failed (400): {"error":"Transcript is too long (max ${MAX_CLONE_TRANSCRIPT_CHARS} characters)."}`,
      );
    }
    updated = {
      ...updated,
      sampleTranscript: patch.transcript,
      master: {
        ...existing.master,
        transcript: patch.transcript,
        transcriptSource: 'user',
        languageCode: undefined,
      },
      languageCode: undefined,
    };
    /* Decision 6's third clause — a non-empty corrected transcript removes
       the CAUSE of a qwen `no-transcript`-flavoured derive failure, so the
       terminal `failed` stamp comes off (same slot-deletion mechanism as
       the retry route below). `''` supplies no fix, so it must NOT clear
       the stamp. */
    if (patch.transcript.trim() && updated.engines.qwen?.status === 'failed') {
      const restEngines = { ...updated.engines };
      delete restEngines.qwen;
      updated = { ...updated, engines: restEngines };
    }
  }
  mockVoiceLibraryEntries = [
    ...mockVoiceLibraryEntries.slice(0, idx),
    updated,
    ...mockVoiceLibraryEntries.slice(idx + 1),
  ];
  return updated;
}

/** Mock mirror of the retry route (Decision 7) — deletes the engine's slot
    key rather than rewriting `status`; a no-op (entry unchanged) when the
    slot isn't `failed`. Mirrors `_mockClonedAssignBlock`'s
    `engine === 'coqui' ? entry.engines?.xtts : entry.engines?.qwen` slot
    mapping. */
export async function mockRetryCloneEngine(
  voiceUuid: string,
  engine: CloneEngineSlot,
): Promise<VoiceLibraryEntry> {
  await wait(60);
  const idx = mockVoiceLibraryEntries.findIndex((e) => e.voiceUuid === voiceUuid);
  if (idx === -1) throw new Error(`No voice-library entry "${voiceUuid}".`);
  const entry = mockVoiceLibraryEntries[idx];
  const slotKey = manifestSlotFor(engine);
  if (entry.engines?.[slotKey]?.status !== 'failed') {
    return entry;
  }
  const restEngines = { ...entry.engines };
  delete restEngines[slotKey];
  const updated: VoiceLibraryEntry = {
    ...entry,
    engines: restEngines,
    updatedAt: new Date().toISOString(),
  };
  mockVoiceLibraryEntries = [
    ...mockVoiceLibraryEntries.slice(0, idx),
    updated,
    ...mockVoiceLibraryEntries.slice(idx + 1),
  ];
  return updated;
}

/* `lib-used` is the fixture wired to MOCK_VOICE_LIBRARY_USAGE (see
   ../mocks/voice-library.ts) — deleting it without confirm exercises the
   409 usage path the real DELETE route returns. */
export async function mockDeleteVoiceLibrary(
  voiceUuid: string,
  opts?: { confirm?: boolean; usageDigest?: string },
): Promise<VoiceLibraryDeleteResult | VoiceLibraryUsageReport> {
  await wait(60);
  const usageDigest = 'mock-usage';
  if (voiceUuid === 'lib-used' && !(opts?.confirm && opts.usageDigest === usageDigest)) {
    return { usage: MOCK_VOICE_LIBRARY_USAGE, usageDigest };
  }
  mockVoiceLibraryEntries = mockVoiceLibraryEntries.filter((e) => e.voiceUuid !== voiceUuid);
  return { deleted: true };
}

/* Resolves after ~300ms (not the usual 60ms) so pending/spinner UI has
   something to render in e2e — mirrors the real design route's synth time. */
export async function mockDesignLibraryVoice(body: {
  name: string;
  persona: string;
  languageCode?: string;
  modelKey?: TtsModelKey;
}): Promise<{ entry: VoiceLibraryEntry; previewUrl: string }> {
  await wait(300);
  const now = new Date().toISOString();
  const entry: VoiceLibraryEntry = {
    voiceUuid: `lib-${makeSecureUuid()}`,
    name: body.name,
    provenance: 'designed',
    tags: [],
    pinned: false,
    ...(body.languageCode ? { languageCode: body.languageCode } : {}),
    persona: body.persona,
    engines: { qwen: { status: 'ready', baseModel: 'qwen3-tts-0.6b-2026-05' } },
    createdAt: now,
    updatedAt: now,
  };
  mockVoiceLibraryEntries = [...mockVoiceLibraryEntries, entry];
  return { entry, previewUrl: stubAudioB };
}

export async function mockRedesignLibraryVoice(
  voiceUuid: string,
  _body: { persona: string; modelKey?: TtsModelKey },
): Promise<{ previewUrl: string }> {
  await wait(300);
  const entry = mockVoiceLibraryEntries.find((e) => e.voiceUuid === voiceUuid);
  if (!entry) throw new Error(`No voice-library entry "${voiceUuid}".`);
  return { previewUrl: stubAudioB };
}

export async function mockPromoteLibraryRedesign(
  voiceUuid: string,
  body?: { persona?: string },
): Promise<VoiceLibraryEntry> {
  await wait(60);
  const idx = mockVoiceLibraryEntries.findIndex((e) => e.voiceUuid === voiceUuid);
  if (idx === -1) throw new Error(`No voice-library entry "${voiceUuid}".`);
  const updated = {
    ...mockVoiceLibraryEntries[idx],
    ...(typeof body?.persona === 'string' ? { persona: body.persona } : {}),
    updatedAt: new Date().toISOString(),
  };
  mockVoiceLibraryEntries = [
    ...mockVoiceLibraryEntries.slice(0, idx),
    updated,
    ...mockVoiceLibraryEntries.slice(idx + 1),
  ];
  return updated;
}

export async function mockDiscardLibraryRedesign(voiceUuid: string): Promise<VoiceLibraryEntry> {
  await wait(60);
  const entry = mockVoiceLibraryEntries.find((e) => e.voiceUuid === voiceUuid);
  if (!entry) throw new Error(`No voice-library entry "${voiceUuid}".`);
  return entry;
}

export async function mockPromoteToLibrary(body: {
  bookId: string;
  characterId: string;
  name: string;
}): Promise<VoiceLibraryEntry> {
  await wait(60);
  const now = new Date().toISOString();
  const entry: VoiceLibraryEntry = {
    voiceUuid: `lib-${makeSecureUuid()}`,
    name: body.name,
    provenance: 'designed',
    tags: [],
    pinned: false,
    engines: { qwen: { status: 'ready', baseModel: 'qwen3-tts-0.6b-2026-05' } },
    promotedFrom: { bookId: body.bookId, characterId: body.characterId },
    createdAt: now,
    updatedAt: now,
  };
  mockVoiceLibraryEntries = [...mockVoiceLibraryEntries, entry];
  return entry;
}

/* #1933 — the mock mirror of the per-engine assign readiness rule on
   server/src/routes/voice-library.ts (`clonedAssignBlock`). See that
   function's doc comment for the full rule table and render-time
   citations; this is the SAME rule, re-derived here because mock mode has
   no server route to call through.

   Mock mode has no filesystem, so it cannot represent the server's
   clip-on-disk `stat()` check (`clonedMasterClipExists`) — a declared
   `master` is treated as present, the same approximation
   `_mockAssignWrittenSlots` already documents for the coqui-derivability
   arm below. */
type MockCloneAssignBlock = 'failed' | 'no-clip' | 'no-transcript';

const MOCK_CLONE_ENGINE_LABELS: Record<CloneEngineSlot, string> = { qwen: 'Qwen', coqui: 'Coqui XTTS v2' };

function otherCloneEngineSlot(engine: CloneEngineSlot): CloneEngineSlot {
  return engine === 'qwen' ? 'coqui' : 'qwen';
}

function _mockClonedAssignBlock(entry: VoiceLibraryEntry, engine: CloneEngineSlot): MockCloneAssignBlock | null {
  const slot = engine === 'coqui' ? entry.engines?.xtts : entry.engines?.qwen;
  if (slot?.status === 'failed') return 'failed';
  if (slot?.status === 'ready') return null;
  if (!entry.master) return 'no-clip';
  if (engine === 'qwen' && !entry.master.transcript?.trim()) return 'no-transcript';
  return null;
}

/** The 409 the ROUTED engine's own readiness failure produces — mirrors
 *  `blockMessage()` on the server, minus the character name (mock mode has
 *  no cast to read one from — see `mockAssignLibraryVoice`'s own doc
 *  comment for why). */
function _mockBlockMessage(block: MockCloneAssignBlock, entry: VoiceLibraryEntry, engine: CloneEngineSlot): string {
  const label = MOCK_CLONE_ENGINE_LABELS[engine];
  switch (block) {
    case 'failed':
      return (
        `"${entry.name}"'s ${label} voice failed to derive, so this character would fail to render on ${label}. ` +
        `Re-clone the voice, or cast this character on ${MOCK_CLONE_ENGINE_LABELS[otherCloneEngineSlot(engine)]} instead.`
      );
    case 'no-clip':
      return (
        `"${entry.name}" has no retained reference clip and its ${label} voice is not ready, so there is ` +
        `nothing to derive it from. Re-clone the voice before assigning it to this character.`
      );
    case 'no-transcript':
      return (
        `"${entry.name}"'s Qwen voice is not ready and its reference clip has no transcript, which a Qwen ` +
        `clone needs. Re-clone the voice with a transcript. Casting this character on Coqui XTTS v2 would let ` +
        `the assign through — Coqui needs no transcript — but the Qwen slot this also writes would stay unusable.`
      );
  }
}

/** The 200 advisory (`warning` field) when the OTHER clone-capable engine
 *  is unusable — mirrors `advisoryMessage()` on the server. */
function _mockAdvisoryMessage(block: MockCloneAssignBlock, entry: VoiceLibraryEntry, engine: CloneEngineSlot): string {
  const label = MOCK_CLONE_ENGINE_LABELS[engine];
  switch (block) {
    case 'failed':
      return (
        `Assigned. Note: "${entry.name}"'s ${label} voice failed to derive, so if this character is ever ` +
        `switched to ${label} it will fail to render. Re-clone the voice to fix it.`
      );
    case 'no-clip':
      return (
        `Assigned. Note: "${entry.name}" has no retained reference clip, so its ${label} voice can never be ` +
        `derived — if this character is ever switched to ${label} it will fail to render.`
      );
    case 'no-transcript':
      return (
        `Assigned. Note: "${entry.name}"'s reference clip has no transcript, which a Qwen clone needs — its ` +
        `Qwen voice can't be derived, so if this character is ever switched to Qwen it will fail to render. ` +
        `Re-clone the voice with a transcript to fix it.`
      );
  }
}

/** The routed engine mock mode resolves a cloned assign to — the caller's
 *  own explicit `modelKey` when present, else 'qwen' (see
 *  `_mockAssignGuardError`'s doc comment for why mock mode can't weigh a
 *  character's own `ttsEngine`/account default the way the real route
 *  does). Shared by the guard and the advisory below so the two evaluate
 *  the SAME routed engine — one predicate, two uses, mirroring the real
 *  route's own `clonedAssignBlock`/`routedEngine` pairing. */
function _mockRoutedEngine(modelKey: TtsModelKey | undefined) {
  return modelKey ? engineForModelKey(modelKey) : 'qwen';
}

/* fs-38 Wave 3c, Task 41, re-verified for #1933 — mirrors the guards on
   server/src/routes/voice-library.ts's POST /:voiceUuid/assign handler:
   revoked consent, then (for a cloned entry) a non-clone-capable routed
   engine, then — #1933 — the routed engine's own per-engine readiness
   (`_mockClonedAssignBlock`, above), replacing the old Qwen-only "not ready
   to assign yet" gate that over-blocked a Coqui-routed assign.

   The real guard also weighs the target character's own `ttsEngine`
   override and the persisted account default, via
   `resolveCharacterEngine`/`getResolvedTtsModelKey()` server-side. This
   mock has no persisted cast or account-default store to read (mock-mode
   characters live in the redux `cast` slice, never round-tripped through
   `api.*`), so it only looks at the caller's own explicit `modelKey` —
   every real caller already sends its pending engine choice (see
   profile-drawer.tsx's `assignMyVoice`) — falling back to 'qwen' (the common
   case) when omitted. It also has no character name to interpolate into
   the message the way the server's `blockMessage`/`advisoryMessage` do —
   these mock strings name the voice and the reason, not the character.

   Exported so the guard itself can be unit-tested directly against ad-hoc
   entries, without growing the shared `MOCK_VOICE_LIBRARY_ENTRIES` fixture
   list (and the e2e voice-library card-count assertions that count it).
   Returns the error message to reject with, or null when the assign is
   allowed. */
export function _mockAssignGuardError(
  entry: VoiceLibraryEntry,
  modelKey: TtsModelKey | undefined,
): string | null {
  if (entry.consent?.revokedAt) {
    return 'Consent for this voice has been revoked.';
  }
  if (entry.provenance === 'cloned') {
    const routedEngine = _mockRoutedEngine(modelKey);
    if (routedEngine !== 'qwen' && routedEngine !== 'coqui') {
      return `Cloned voices render on Qwen or Coqui XTTS v2, but this book is set to ${routedEngine}. Switch the book's engine to Qwen or Coqui XTTS v2 before assigning this character.`;
    }
    const block = _mockClonedAssignBlock(entry, routedEngine);
    if (block) return _mockBlockMessage(block, entry, routedEngine);
  }
  return null;
}

/* GATE 1 [F1] — the mock's mirror of the real route's `shouldWriteCoquiSlot`
   (server/src/routes/voice-library.ts). The qwen slot is unconditional there
   and here.

   The coqui arm is an APPROXIMATION, deliberately: the real route decides a
   DESIGNED entry by `stat`-ing its retained reference clip on disk
   (`hasRetainedDesignedClip`), and mock mode has no filesystem to stat. The
   nearest observable proxy on the entry itself is whether it carries an
   `xtts` artifact slot at all — a designed voice that has already derived on
   Coqui necessarily had a clip to derive from. So the two can disagree for
   one case the mock cannot represent (a designed entry that still has its
   clip but has never derived); every mock fixture is unambiguous. CLONED
   entries always qualify and IMPORTED never do — those two arms are exact.

   Exported for direct unit testing, same rationale as `_mockAssignGuardError`
   above. */
export function _mockAssignWrittenSlots(entry: VoiceLibraryEntry): CloneEngineSlot[] {
  const coqui =
    entry.provenance === 'cloned' ||
    (entry.provenance === 'designed' && !!entry.engines?.xtts);
  return coqui ? ['qwen', 'coqui'] : ['qwen'];
}

/* #1933 — the mock's mirror of the real route's `clonedAdvisory` (§2d/§3b
   of the implementation brief): `_mockAssignWrittenSlots` persists BOTH
   clone-capable slots unconditionally for a cloned entry, regardless of
   which engine the assign was routed for, so this warns when the OTHER
   engine's slot is unusable. Exported for direct unit testing, same
   rationale as `_mockAssignGuardError` above — this is the "200 advisory"
   half of the #1933 rule; `_mockAssignGuardError` above is the "409" half,
   both built on the same `_mockClonedAssignBlock` predicate. */
export function _mockAssignAdvisory(
  entry: VoiceLibraryEntry,
  modelKey: TtsModelKey | undefined,
): string | undefined {
  if (entry.provenance !== 'cloned') return undefined;
  const routedEngine = _mockRoutedEngine(modelKey);
  if (routedEngine !== 'qwen' && routedEngine !== 'coqui') return undefined;
  const otherEngine = otherCloneEngineSlot(routedEngine);
  const otherBlock = _mockClonedAssignBlock(entry, otherEngine);
  return otherBlock ? _mockAdvisoryMessage(otherBlock, entry, otherEngine) : undefined;
}

type MockSeriesBook = NonNullable<AssignLibraryVoiceRefusal['seriesBooks']>[number];

/* The uuids "Only this book" made: a row on one is kept different on purpose. */
const MOCK_SEPARATED_UUIDS = new Set<string>();

/* #4948 — the mock's mirror of the route's confirming mode, over MOCK_BOOK_STATES.
   Approximations: "the same person" is a matching id or name, no row borrows
   another's voice, no voice file can be missing, and no state file can be damaged. */
function _mockAssignConfirmed(
  entry: VoiceLibraryEntry,
  body: AssignLibraryVoiceBody,
  confirm: AssignLibraryVoiceConfirm,
): AssignLibraryVoiceResult {
  const picked = MOCK_BOOK_STATES.get(body.bookId);
  const row = picked?.cast?.characters.find((c) => c.id === body.characterId);
  if (!picked?.cast || !row) throw new Error('That character is no longer in this book.');
  if (entry.consent?.revokedAt) throw new Error('Consent for this voice has been revoked.');

  const uuid = entry.voiceUuid;
  const written = _mockAssignWrittenSlots(entry);
  const routedFor = (c: Character) => c.ttsEngine ?? _mockRoutedEngine(body.modelKey);
  const engineFor = (c: Character): CloneEngineSlot => {
    const routed = routedFor(c);
    return routed === 'coqui' && written.includes('coqui') ? 'coqui' : 'qwen';
  };
  const needsSwitch = (c: Character) => engineFor(c) !== routedFor(c);
  const replaces = (c: Character): MockSeriesBook['replaces'] => {
    const { qwen, coqui } = c.overrideTtsVoices ?? {};
    const held = [
      qwen?.libraryUuid !== uuid ? qwen : undefined,
      written.includes('coqui') && coqui?.libraryUuid !== uuid && coqui?.libraryUuid
        ? coqui
        : undefined,
    ].find(Boolean);
    if (!held) return null;
    if (!held.libraryUuid) return 'designed';
    return held.provenance === 'cloned' ? 'clone' : 'my_voice';
  };

  const engine = engineFor(row);
  const block = entry.provenance === 'cloned' ? _mockClonedAssignBlock(entry, engine) : null;
  if (block) throw new Error(_mockBlockMessage(block, entry, engine));

  const { state } = picked;
  const others = state.isStandalone
    ? []
    : [...MOCK_BOOK_STATES.values()]
        .filter(
          (b) =>
            b.state.bookId !== body.bookId &&
            !b.state.isStandalone &&
            b.state.author === state.author &&
            b.state.series === state.series,
        )
        .sort((a, b) => (a.state.seriesPosition ?? 0) - (b.state.seriesPosition ?? 0));
  const series = others.flatMap((book) => {
    const rows = (book.cast?.characters ?? []).filter(
      (c) => c.id === row.id || c.name === row.name,
    );
    if (rows.length === 0) return [];
    const keptApart = rows.some(
      (c) =>
        c.declinedVoiceFrom?.includes(body.bookId) ||
        (!!row.voiceUuid && c.declinedVoiceUuids?.includes(row.voiceUuid)) ||
        (!!c.voiceUuid &&
          c.voiceUuid !== row.voiceUuid &&
          !row.declinedVoiceUuids?.includes(c.voiceUuid) &&
          MOCK_SEPARATED_UUIDS.has(c.voiceUuid)),
    );
    const plays = rows.every((c) => c.overrideTtsVoices?.[engineFor(c)]?.libraryUuid === uuid);
    const entryState: MockSeriesBook['state'] = !book.state.castConfirmed
      ? 'not_confirmed'
      : !state.language || book.state.language !== state.language
        ? 'other_language'
        : keptApart
          ? 'kept_different'
          : plays
            ? 'same'
            : 'differs';
    const found: MockSeriesBook = {
      bookId: book.state.bookId,
      title: book.state.title,
      state: entryState,
      replaces: plays ? null : (rows.map(replaces).find(Boolean) ?? null),
      switchEngine: rows.some(needsSwitch),
      borrows: false,
    };
    return [{ book, rows, found }];
  });

  const all = confirm.series === 'all';
  const rewritten = all ? series.filter((s) => s.found.state === 'differs') : [];
  /* As the route's digest: the picked row's voices, then the list (JSON has no line break). */
  const pickedPart = JSON.stringify(row.overrideTtsVoices ?? null);
  const seriesDigest = `${pickedPart}\n${JSON.stringify(
    series.map((s) => [s.found, s.rows.map((c) => c.overrideTtsVoices)]),
  )}`;
  const picking = { bookId: body.bookId, characterId: row.id };
  const differing = series.flatMap((s) =>
    s.found.state === 'differs'
      ? s.rows.map((c) => ({ bookId: s.found.bookId, characterId: c.id }))
      : [],
  );
  const asksSeries = series.some((s) => s.found.state === 'differs');
  const lastVoiceBySeries = asksSeries
    ? { all: mockLastVoice([picking, ...differing]), book: mockLastVoice([picking]) }
    : undefined;
  const lastPlain = asksSeries ? undefined : mockLastVoice([picking]);
  const anyLast = lastVoiceBySeries ? (lastVoiceBySeries.all ?? lastVoiceBySeries.book) : lastPlain;
  const sent = confirm.seriesDigest;
  const rowChanged = sent !== undefined && sent.split('\n')[0] !== pickedPart;
  const listChanged = rowChanged || (all && sent !== undefined && sent !== seriesDigest);
  const stale = listChanged || (all && sent === undefined && series.length > 0);
  const answered: AssignLibraryVoiceConfirm = stale ? {} : confirm;
  const needs: NonNullable<AssignLibraryVoiceRefusal['needs']> = [];
  const hasVoice = replaces(row) !== null;
  const last =
    lastVoiceBySeries && answered.series ? lastVoiceBySeries[answered.series] : anyLast;
  if (
    (hasVoice ||
      rewritten.some((s) => s.found.replaces) ||
      (last && !needsSwitch(row) && !asksSeries)) &&
    !answered.replace
  ) {
    needs.push('replace');
  }
  if ((needsSwitch(row) || rewritten.some((s) => s.found.switchEngine)) && !answered.switchEngine) {
    needs.push('switch_engine');
  }
  if (answered.series === undefined && series.some((s) => s.found.state === 'differs')) {
    needs.push('series');
  }
  if (stale || needs.length > 0) {
    const message = rowChanged
      ? `"${row.name}" changed voice while you were choosing, so nothing was assigned yet. Check it again.`
      : listChanged
        ? 'The books changed while you were choosing, so nothing was assigned yet. Check the list again.'
        : 'Confirm this assignment before it is made.';
    throw Object.assign(new Error(message), {
      code: 'confirm_needed' as const,
      needs,
      engine: routedFor(row),
      seriesBooks: series.map((s) => s.found),
      seriesDigest,
      picked: {
        hasVoice,
        switchEngine: needsSwitch(row),
        overrideTtsVoices: row.overrideTtsVoices ?? {},
      },
      ...(listChanged ? { listChanged: true } : {}),
      ...(lastVoiceBySeries && !answered.series && anyLast ? { lastVoiceBySeries } : {}),
      ...((!lastVoiceBySeries || answered.series) && last ? { lastVoice: last } : {}),
    });
  }

  const withVoice = (c: Character): Character => {
    const slot = { libraryUuid: uuid, provenance: entry.provenance };
    const next: Character = {
      ...c,
      overrideTtsVoices: {
        ...c.overrideTtsVoices,
        qwen: { ...slot, name: `qwen-${uuid}` },
        ...(written.includes('coqui') ? { coqui: { ...slot, name: `xtts-${uuid}` } } : {}),
      },
      ttsEngine: engineFor(c),
      voiceState: c.voiceState === 'locked' ? 'locked' : 'tuned',
    };
    delete next.matchFactors;
    return next;
  };
  const save = (book: BookStateResponse, ids: string[], change: (c: Character) => Character) =>
    MOCK_BOOK_STATES.set(book.state.bookId, {
      ...book,
      cast: {
        ...book.cast,
        characters: (book.cast?.characters ?? []).map((c) =>
          ids.includes(c.id) ? change(c) : c,
        ),
      },
    });

  let character = withVoice(row);
  if (confirm.series === 'book' && series.length > 0) {
    /* Later books are kept apart by the new uuid alone. */
    const position = state.seriesPosition;
    const apart = series
      .filter((s) => {
        const theirs = s.book.state.seriesPosition;
        const later = position != null && theirs != null && theirs > position;
        return s.found.state === 'differs' && !later;
      })
      .map((s) => s.found.bookId);
    const voiceUuid = makeSecureUuid();
    MOCK_SEPARATED_UUIDS.add(voiceUuid);
    character = {
      ...character,
      voiceUuid,
      ...(row.voiceUuid
        ? { declinedVoiceUuids: [...(row.declinedVoiceUuids ?? []), row.voiceUuid] }
        : {}),
      ...(apart.length
        ? { declinedVoiceFrom: [...(row.declinedVoiceFrom ?? []), ...apart] }
        : {}),
    };
  }
  if (all) {
    const shared = { voiceId: row.voiceId ?? row.id, voiceUuid: row.voiceUuid ?? makeSecureUuid() };
    const shares = series.filter(
      (s) => s.found.state === 'differs' || s.found.state === 'same',
    );
    const books = new Set([body.bookId, ...shares.map((s) => s.found.bookId)]);
    const uuids = new Set([row.voiceUuid, ...shares.flatMap((s) => s.rows.map((c) => c.voiceUuid))]);
    /* Marks against what now shares the voice go, on every row written. */
    const unmarked = (c: Character): Character => {
      const next = { ...c };
      const from = c.declinedVoiceFrom?.filter((id) => !books.has(id));
      const voices = c.declinedVoiceUuids?.filter((u) => !uuids.has(u));
      if (from?.length) next.declinedVoiceFrom = from;
      else delete next.declinedVoiceFrom;
      if (voices?.length) next.declinedVoiceUuids = voices;
      else delete next.declinedVoiceUuids;
      return next;
    };
    character = unmarked({ ...character, ...shared });
    for (const s of shares) {
      save(s.book, s.rows.map((c) => c.id), (c) => ({
        ...unmarked(s.found.state === 'differs' ? withVoice(c) : c),
        ...shared,
      }));
    }
  }
  save(picked, [row.id], () => character);

  const otherSlot = otherCloneEngineSlot(engine);
  const otherBlock =
    entry.provenance === 'cloned' ? _mockClonedAssignBlock(entry, otherSlot) : null;
  return {
    updated: 1,
    written,
    character,
    ...(otherBlock ? { warning: _mockAdvisoryMessage(otherBlock, entry, otherSlot) } : {}),
    ...(all
      ? {
          books: [
            { bookId: body.bookId, title: state.title, outcome: 'assigned' as const },
            ...series.map(({ found }) => ({
              bookId: found.bookId,
              title: found.title,
              outcome:
                found.state === 'differs'
                  ? ('assigned' as const)
                  : found.state === 'same'
                    ? ('unchanged' as const)
                    : ('left_alone' as const),
            })),
          ],
        }
      : {}),
  };
}

export async function mockAssignLibraryVoice(
  voiceUuid: string,
  body: AssignLibraryVoiceBody,
): Promise<AssignLibraryVoiceResult> {
  await wait(60);
  const entry = mockVoiceLibraryEntries.find((e) => e.voiceUuid === voiceUuid);
  if (!entry) throw new Error(`No voice-library entry "${voiceUuid}".`);
  if (body.confirm) return _mockAssignConfirmed(entry, body, body.confirm);
  const guardError = _mockAssignGuardError(entry, body.modelKey);
  if (guardError) throw new Error(guardError);

  const warning = _mockAssignAdvisory(entry, body.modelKey);
  return { updated: 1, written: _mockAssignWrittenSlots(entry), ...(warning ? { warning } : {}) };
}

/* GATE 1 — mock "Remove voice". Mock mode keeps characters in the redux cast
   slice, never round-tripped through `api.*`, so this has no cast.json to
   inspect and cannot narrow `cleared` to the slots that really pointed at
   this voice. It therefore names BOTH clone-capable slots, and correctness is
   carried by the reducer that consumes it: `castActions.clearOverrideVoiceSlot`
   applies the SAME `slot.libraryUuid === voiceUuid` predicate the real route
   applies server-side, so an over-broad `cleared` still cannot remove a slot
   holding a different library voice. */
export async function mockUnassignLibraryVoice(
  _voiceUuid: string,
  _args: { bookId: string; characterId: string },
): Promise<UnassignLibraryVoiceResult> {
  await wait(60);
  return { cleared: ['qwen', 'coqui'] };
}

export async function mockSampleLibraryVoice(
  voiceUuid: string,
  _opts?: { modelKey?: TtsModelKey },
): Promise<{ url: string }> {
  await wait(60);
  const entry = mockVoiceLibraryEntries.find((e) => e.voiceUuid === voiceUuid);
  if (!entry) throw new Error(`No voice-library entry "${voiceUuid}".`);
  return { url: stubAudioA };
}

/** The canned "Whisper" transcript mock ingest returns. Shared with
 *  mockCloneVoice so the two can't drift — if they did, mock mode would report
 *  `transcriptSource: 'user'` for a transcript the user never touched (#1836). */
/* #4864 — under VITE_DEMO_CAPTURE the "Whisper" text is a Hollow Tide line,
   so the clone-sample marketing shot shows a believable transcript. */
const MOCK_WHISPER_TRANSCRIPT = DEMO_CAPTURE ? HOLLOW_TIDE_CLONE_TRANSCRIPT : 'the quick brown fox jumped';

export async function mockCloneVoiceSample(_form: FormData): Promise<CloneSampleCandidate> {
  await wait(300);
  return {
    candidateId: `cand-${makeSecureUuid().slice(0, 8)}`,
    transcript: MOCK_WHISPER_TRANSCRIPT,
    durationSeconds: 9,
    sampleRate: 24_000,
    qualityWarnings: [],
    /* #1951 — `null` is the real "Whisper reported no language" value, not a
       stand-in for a missing field: mock mode never runs Whisper, so claiming a
       detection here would make the mock wizard label a clone with a language
       nothing detected. */
    detectedLanguage: null,
  };
}

export async function mockCloneVoice(body: CloneVoiceBody): Promise<VoiceLibraryEntry> {
  await wait(300);
  /* #1836 — mirror the route's 400 on an over-length transcript, so mock mode
     is never more permissive than the real server on a rejection the wizard
     can surface. (The panel blocks Continue before this can fire from the UI;
     the guard is here for parity, and for the day that panel gate moves.)
     Identical to what realCloneVoice throws — it shows the route's
     `{ error }` sentence alone (failureSentence, #5000) — so the mock throws
     the bare sentence the wizard would render. */
  if (typeof body.transcript === 'string' && body.transcript.length > MAX_CLONE_TRANSCRIPT_CHARS) {
    throw new Error(`Transcript is too long (max ${MAX_CLONE_TRANSCRIPT_CHARS} characters).`);
  }
  /* #1974 — mirror the real route's structural validation of the consent
     draft BEFORE the attestedBy gate. The route rejects a malformed consent
     with 422 (structural), then rejects missing attestedBy with 400 (attester).
     Without this guard, a missing consent would throw a raw TypeError here,
     diverging from the real path. */
  const consentDraft = body.consent as Record<string, unknown> | undefined;
  const personName = typeof consentDraft?.personName === 'string' ? consentDraft.personName.trim() : '';
  const relationship = consentDraft?.relationship;
  const relationshipValid =
    relationship === 'self' ||
    relationship === 'family-with-permission' ||
    relationship === 'guardian-of-minor';
  const permittedUseValid = consentDraft?.permittedUse === 'personal';
  if (!personName || !relationshipValid || !permittedUseValid) {
    throw new Error('A complete consent record (person, relationship, permitted use) is required.');
  }
  const now = new Date().toISOString();
  /* #1836 — mirror the real route: a supplied non-blank transcript wins over
     the canned Whisper text and flips transcriptSource to 'user'. Without
     this the mock keeps reproducing the very bug the real path just fixed. */
  /* typeof-narrowed like the guard above and like the route, which pins
     "ignores a non-string transcript and falls back to the Whisper text".
     `body.transcript?.trim()` alone would TypeError in the mock on a truthy
     non-string, where the real route 200s. */
  const supplied = typeof body.transcript === 'string' ? body.transcript.trim() : '';
  const transcript = supplied || MOCK_WHISPER_TRANSCRIPT;
  /* #1959 — mirror the real route's gate: a non-self relationship must have
     a non-blank attestedBy. For `guardian-of-minor` that means the attester's
     name, never falling back to the child's personName (which would persist a
     record claiming the minor attested for themselves). Only `self` is allowed
     to omit attestedBy and fall back to personName. Checked before any entry
     construction, so an incomplete caller never gets a persisted entry. */
  const attestedByTrimmed =
    typeof body.consent.attestedBy === 'string' ? body.consent.attestedBy.trim() : '';
  if (relationship !== 'self' && !attestedByTrimmed) {
    throw new Error(
      '`consent.attestedBy` is required when `consent.relationship` is not "self".',
    );
  }
  const entry: VoiceLibraryEntry = {
    voiceUuid: `lib-clone-${makeSecureUuid()}`,
    name: body.name?.trim() || body.consent.personName,
    provenance: 'cloned',
    tags: [],
    pinned: false,
    /* #1943 — mirror the real route here too: the attester is not necessarily
       the person being cloned, and hardcoding personName made the mock
       reproduce the very bug the real path just fixed (a guardian-of-minor
       record claiming the child attested for themselves). Same trim +
       blank-falls-back-to-personName normalisation as validateConsentDraft. */
    consent: {
      ...body.consent,
      attestedAt: now,
      attestedBy: attestedByTrimmed || body.consent.personName,
    },
    master: {
      clipFile: 'master.wav',
      sampleRate: 24_000,
      durationSeconds: 10,
      transcript,
      transcriptSource: supplied && supplied !== MOCK_WHISPER_TRANSCRIPT ? 'user' : 'whisper',
      captureMethod: 'upload',
    },
    sampleTranscript: transcript,
    sampleMeta: { qualityChecks: { cloneCosine: 0.62 } },
    engines: { qwen: { status: 'ready', baseModel: 'qwen3-tts-0.6b-2026-05' } },
    createdAt: now,
    updatedAt: now,
  };
  mockVoiceLibraryEntries = [...mockVoiceLibraryEntries, entry];
  return entry;
}

export async function mockRevokeVoiceLibraryEntry(voiceUuid: string): Promise<VoiceLibraryEntry> {
  await wait(150);
  mockVoiceLibraryEntries = mockVoiceLibraryEntries.map((e) =>
    e.voiceUuid === voiceUuid && e.consent
      ? { ...e, consent: { ...e.consent, revokedAt: new Date().toISOString() } }
      : e,
  );
  const entry = mockVoiceLibraryEntries.find((e) => e.voiceUuid === voiceUuid);
  if (!entry) throw new Error(`No voice-library entry "${voiceUuid}".`);
  return entry;
}

/* Chapter audio + revisions polling stay mocked for now — both belong to the
   playback slice that comes after this one. */
const real = {
  listBookBackups: realListBookBackups,
  backupBookNow: realBackupBookNow,
  restoreBookBackup: realRestoreBookBackup,
  getUserSettings: realGetUserSettings,
  putUserSettings: realPutUserSettings,
  putGeminiKey: realPutGeminiKey,
  getAnalyzerModels: realGetAnalyzerModels,
  testAnalyzerModel: realTestAnalyzerModel,
  previewAnalyzerEndpointModels: realPreviewAnalyzerEndpointModels,
  createAnalyzerEndpoint: realCreateAnalyzerEndpoint,
  updateAnalyzerEndpoint: realUpdateAnalyzerEndpoint,
  deleteAnalyzerEndpoint: realDeleteAnalyzerEndpoint,
  putAnalyzerEndpointKey: realPutAnalyzerEndpointKey,
  acknowledgeDroppedEndpointEntries: realAcknowledgeDroppedEndpointEntries,
  getAppInfo: realGetAppInfo,
  getUpdateStatus: realGetUpdateStatus,
  checkCompanionApk: realCheckCompanionApk,
  dismissWhatsNew: realDismissWhatsNew,
  upgradeStage: realUpgradeStage,
  upgradeApply: realUpgradeApply,
  upgradeAbort: realUpgradeAbort,
  upgradeState: realUpgradeState,
  testSyncFolderPath: realTestSyncFolderPath,
  getLibrary: realGetLibrary,
  getSeriesMemory: realGetSeriesMemory,
  getVoices: realGetVoices,
  setVoicePin: realSetVoicePin,
  getBaseVoices: realGetBaseVoices,
  setVoiceOverride: realSetVoiceOverride,
  setVoiceOverrideLinked: realSetVoiceOverrideLinked,
  setCastTier: realSetCastTier,
  getBookState: realGetBookState,
  putBookState: realPutBookState,
  getListenProgress: realGetListenProgress,
  putListenProgress: realPutListenProgress,
  putListenStats: realPutListenStats,
  getLibraryStats: realGetLibraryStats,
  getContinueListening: realGetContinueListening,
  setShelfStatus: realSetShelfStatus,
  findCoverCandidates: realFindCoverCandidates,
  setCover: realSetCover,
  removeCover: realRemoveCover,
  setDesignedCover: realSetDesignedCover,
  getCoverMeta: realGetCoverMeta,
  uploadCover: realUploadCover,
  findStagedCoverCandidates: realFindStagedCoverCandidates,
  stagedCoverPreviewUrl: realStagedCoverPreviewUrl,
  stagedDesignedPreviewUrl: realStagedDesignedPreviewUrl,
  uploadStagedCover: realUploadStagedCover,
  probeStagedPreview: realProbeStagedPreview,
  patchCoverFraming: realPatchCoverFraming,
  getAnalysisState: realGetAnalysisState,
  getBookBusy: realGetBookBusy,
  getActiveAnalyses: realGetActiveAnalyses,
  getDroppedQuotes: realGetDroppedQuotes,
  importManuscript: realImportManuscript,
  confirmBook: realConfirmBook,
  uploadManuscript: realUploadManuscript,
  analyseManuscript: realAnalyseManuscript,
  matchVoices: realMatchVoices,
  mergeCharacters: realMergeCharacters,
  listMergeSuggestions: realListMergeSuggestions,
  acceptMergeSuggestion: realAcceptMergeSuggestion,
  dismissMergeSuggestion: realDismissMergeSuggestion,
  seriesPatchCharacter: realSeriesPatchCharacter,
  unlinkAlias: realUnlinkAlias,
  addAlias: realAddAlias,
  repointAlias: realRepointAlias,
  generateVoiceStyle: realGenerateVoiceStyle,
  generateAllVoiceStyles: realGenerateAllVoiceStyles,
  fetchDesignedPersona: realFetchDesignedPersona,
  designQwenVoice: realDesignQwenVoice,
  detectEmotions: realDetectEmotions,
  detectInstruct: realDetectInstruct,
  reviewScript: realReviewScript,
  cancelScriptReview: realCancelScriptReview,
  attachScriptReview: realAttachScriptReview,
  getScriptReviewState: realGetScriptReviewState,
  discardScriptReview: realDiscardScriptReview,
  resolveScriptReviewOps: realResolveScriptReviewOps,
  patchScriptReviewSelection: realPatchScriptReviewSelection,
  removeQwenVariant: realRemoveQwenVariant,
  promoteQwenVoice: realPromoteQwenVoice,
  discardQwenPreview: realDiscardQwenPreview,
  overrideLibraryCast: realOverrideLibraryCast,
  getSeriesRoster: realGetSeriesRoster,
  getSeriesCast: realGetSeriesCast,
  linkPriorCharacter: realLinkPriorCharacter,
  notLinkedTo: realNotLinkedTo,
  removeNotLinkedTo: realRemoveNotLinkedTo,
  declineVoiceLink: realDeclineVoiceLink,
  copyVoice: realCopyVoice,
  rejectOrphanMatch: realRejectOrphanMatch,
  undoRejectOrphanMatch: realUndoRejectOrphanMatch,
  linkOrphanMatch: realLinkOrphanMatch,
  addFromSeriesRoster: realAddFromSeriesRoster,
  createCharacter: realCreateCharacter,
  deleteBook: realDeleteBook,
  reparseBook: realReparseBook,
  loadSample: realLoadSample,
  replaceManuscript: realReplaceManuscript,
  setChapterExcluded: realSetChapterExcluded,
  setChapterHeld: realSetChapterHeld,
  renameChapter: realRenameChapter,
  mergeChapters: realMergeChapters,
  splitChapter: realSplitChapter,
  reorderChapters: realReorderChapters,
  excludeChapters: realExcludeChapters,
  refreshChapterTitles: realRefreshChapterTitles,
  runAnalysisForChapters: realRunAnalysisForChapters,
  getVoiceSample: realGetVoiceSample,
  getBaseVoiceSample: realGetBaseVoiceSample,
  streamGeneration: realStreamGeneration,
  streamSplice: realStreamSplice,
  streamQaRepair: realStreamQaRepair,
  pauseGeneration: realPauseGeneration,
  pauseAnalysis: realPauseAnalysis,
  startCastDesign: realStartCastDesign,
  subscribeCastDesign: realSubscribeCastDesign,
  getCastDesignStatus: realGetCastDesignStatus,
  pauseCastDesign: realPauseCastDesign,
  startSingleDesign: realStartSingleDesign,
  subscribeSingleDesign: realSubscribeSingleDesign,
  getSingleDesignStatus: realGetSingleDesignStatus,
  getSidecarHealth: realGetSidecarHealth,
  installWhisper: realInstallWhisper,
  getModelInventory: realGetModelInventory,
  removeModel: realRemoveModel,
  getGpuQueueState: realGetGpuQueueState,
  getGpuTripStatus: realGetGpuTripStatus,
  getDiagnostics: realGetDiagnostics,
  getSetupReadiness: realGetSetupReadiness,
  getModelsStatus: realGetModelsStatus,
  completeSetup: realCompleteSetup,
  getTourStatus: realGetTourStatus,
  completeTour: realCompleteTour,
  runSmokeTest: realRunSmokeTest,
  getOllamaHealth: realGetOllamaHealth,
  loadSidecar: realLoadSidecar,
  unloadSidecar: realUnloadSidecar,
  loadAnalyzer: realLoadAnalyzer,
  unloadAnalyzer: realUnloadAnalyzer,
  getWorkspaceInfo: realGetWorkspaceInfo,
  getWorkspaceChangelog: realGetWorkspaceChangelog,
  createBookExport: realCreateBookExport,
  getBookExport: realGetBookExport,
  listBookExports: realListBookExports,
  cancelBookExport: realCancelBookExport,
  createBookShareLink: realCreateBookShareLink,
  exportPortable: realExportPortable,
  importPortable: realImportPortable,
  getExportLanUrls: realGetExportLanUrls,
  createPairSession: realCreatePairSession,
  createDevicePairSession: realCreateDevicePairSession,
  listDevices: realListDevices,
  revokeDevice: realRevokeDevice,
  regenerateLanCert: realRegenerateLanCert,
  getLanCertStatus: realGetLanCertStatus,
  redeemBrowserPair: realRedeemBrowserPair,
  getChapterAudio: async ({ bookId, chapterId }: AudioArgs): Promise<ChapterAudio> => {
    const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/chapters/${chapterId}/audio`);
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Chapter audio fetch failed (${res.status}): ${detail || res.statusText}`);
    }
    return res.json();
  },
  /* Preserved (A) audio for revision-diff a/b audition. 404 when no
     `.previous.*` pair exists — caller (revision-diff player) handles
     by rendering the "Original audio not preserved" copy. */
  getChapterAudioPrevious: async ({
    bookId,
    chapterId,
  }: AudioArgs): Promise<ChapterAudio | null> => {
    const res = await fetch(
      `/api/books/${encodeURIComponent(bookId)}/chapters/${chapterId}/audio/previous`,
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Previous audio fetch failed (${res.status}): ${detail || res.statusText}`);
    }
    return res.json();
  },
  /* Plan 286 — server-owned revisions operations (plan 285 routes). */
  acceptRevision: async ({
    bookId,
    revisionId,
    selection,
  }: {
    bookId: string;
    revisionId: string;
    selection?: Record<number, 'A' | 'B'>;
  }): Promise<RevisionsState> => {
    const res = await fetch(
      `/api/books/${encodeURIComponent(bookId)}/revisions/${encodeURIComponent(revisionId)}/accept`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(selection ? { selection } : {}),
      },
    );
    if (!res.ok) throw await revisionOpFailureFrom(res, `Accept failed (${res.status}).`);
    return res.json();
  },
  rejectRevision: async ({
    bookId,
    revisionId,
  }: {
    bookId: string;
    revisionId: string;
  }): Promise<RevisionsState> => {
    const res = await fetch(
      `/api/books/${encodeURIComponent(bookId)}/revisions/${encodeURIComponent(revisionId)}/reject`,
      { method: 'POST' },
    );
    if (!res.ok) throw await revisionOpFailureFrom(res, `Reject failed (${res.status}).`);
    return res.json();
  },
  dismissDrift: async ({
    bookId,
    driftId,
  }: {
    bookId: string;
    driftId: string;
  }): Promise<RevisionsState> => {
    const res = await fetch(
      `/api/books/${encodeURIComponent(bookId)}/drift/${encodeURIComponent(driftId)}/dismiss`,
      { method: 'POST' },
    );
    if (!res.ok) throw await revisionOpFailureFrom(res, `Dismiss failed (${res.status}).`);
    return res.json();
  },
  restorePreviousUnrecorded: async ({
    bookId,
    chapterId,
  }: {
    bookId: string;
    chapterId: number;
  }): Promise<'restored' | 'none'> => {
    const res = await fetch(
      `/api/books/${encodeURIComponent(bookId)}/chapters/${chapterId}/audio/previous/restore-unrecorded`,
      { method: 'POST' },
    );
    if (res.status === 204) return 'restored';
    if (res.status === 404) return 'none';
    throw await revisionOpFailureFrom(res, `Restore failed (${res.status}).`);
  },
  pollRevisions: async ({ bookId }: PollArgs): Promise<RevisionsResponse> => {
    const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/revisions`);
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Revisions poll failed (${res.status}): ${detail || res.statusText}`);
    }
    return res.json();
  },
  /* Plan 83 — background-drift fan-out across non-active books. Active-
     book poll keeps using pollRevisions above; the layout.tsx two-tier
     poller calls this every 120s for every book past the cast-pending
     stage. Server returns { byBookId: { [bookId]: RevisionsResponse } }
     and silently omits any bookId that's not on disk. */
  pollRevisionsBulk: async ({
    bookIds,
  }: {
    bookIds: string[];
  }): Promise<BulkRevisionsResponse> => {
    if (bookIds.length === 0) return { byBookId: {} };
    const url = `/api/revisions?bookIds=${bookIds.map(encodeURIComponent).join(',')}`;
    const res = await fetch(url);
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Bulk revisions poll failed (${res.status}): ${detail || res.statusText}`);
    }
    return res.json();
  },
  /* Plan 86 — dev-only worktree dashboard backing. The server route 404s
     in production; the api caller surfaces that as a thrown Error so the
     view shows a "dev-only" message. */
  getWorktrees: async (): Promise<{
    worktrees: Array<{
      path: string;
      branch: string | null;
      head: string | null;
      ports: Record<string, string>;
      vitePort: number;
      alive: boolean;
    }>;
  }> => {
    const res = await fetch('/api/worktrees');
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Worktrees fetch failed (${res.status}): ${detail || res.statusText}`);
    }
    return res.json();
  },
  /* Live generation throughput for the dev top-bar RTF pill (GET
     /api/generation/stats). Fields are all-null when idle. */
  getGenerationStats: async (): Promise<GenerationStatsResponse> => {
    const res = await fetch('/api/generation/stats');
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Generation stats fetch failed (${res.status}): ${detail || res.statusText}`);
    }
    return res.json();
  },
  /* fs-20 — per-run resource telemetry for the Admin trend panel (GET
     /api/generation/telemetry). Newest-first; empty when nothing recorded. */
  getResourceTelemetry: async (limit?: number): Promise<{ records: ResourceTelemetryRecord[] }> => {
    const qs = limit != null ? `?limit=${encodeURIComponent(limit)}` : '';
    const res = await fetch(`/api/generation/telemetry${qs}`);
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        `Resource telemetry fetch failed (${res.status}): ${detail || res.statusText}`,
      );
    }
    return res.json();
  },
  /* Analyzer eval-rate telemetry for the Admin analyzer-throughput panel
     (GET /api/generation/analyzer-stats). Newest-first; empty when none. */
  getAnalyzerStats: async (limit?: number): Promise<{ records: AnalyzerEvalRecord[] }> => {
    const qs = limit != null ? `?limit=${limit}` : '';
    const res = await fetch(`/api/generation/analyzer-stats${qs}`);
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Analyzer stats fetch failed (${res.status}): ${detail || res.statusText}`);
    }
    return res.json();
  },
  getConfig: realGetConfig,
  putConfig: realPutConfig,
  resetConfig: realResetConfig,
  cleanupEnvKnobs: realCleanupEnvKnobs,
  getPrompt: realGetPrompt,
  putPrompt: realPutPrompt,
  resetPrompt: realResetPrompt,
  restartSidecar: realRestartSidecar,
  getGpuDevices: realGetGpuDevices,
  getAnalyzerDevice: realGetAnalyzerDevice,
  getAnalyzerGpuSplit: realGetAnalyzerGpuSplit,
  getQaReport: realGetQaReport,
  resumeScoring: realResumeScoring,
  listVoiceLibrary: realListVoiceLibrary,
  patchVoiceLibrary: realPatchVoiceLibrary,
  retryCloneEngine: realRetryCloneEngine,
  deleteVoiceLibrary: realDeleteVoiceLibrary,
  designLibraryVoice: realDesignLibraryVoice,
  redesignLibraryVoice: realRedesignLibraryVoice,
  promoteLibraryRedesign: realPromoteLibraryRedesign,
  discardLibraryRedesign: realDiscardLibraryRedesign,
  promoteToLibrary: realPromoteToLibrary,
  assignLibraryVoice: realAssignLibraryVoice,
  unassignLibraryVoice: realUnassignLibraryVoice,
  sampleLibraryVoice: realSampleLibraryVoice,
  cloneVoiceSample: realCloneVoiceSample,
  cloneVoice: realCloneVoice,
  revokeVoiceLibraryEntry: realRevokeVoiceLibraryEntry,
};

const mock = {
  listBookBackups: mockListBookBackups,
  backupBookNow: mockBackupBookNow,
  restoreBookBackup: mockRestoreBookBackup,
  getUserSettings: mockGetUserSettings,
  putUserSettings: mockPutUserSettings,
  putGeminiKey: mockPutGeminiKey,
  createAnalyzerEndpoint: mockCreateAnalyzerEndpoint,
  updateAnalyzerEndpoint: mockUpdateAnalyzerEndpoint,
  deleteAnalyzerEndpoint: mockDeleteAnalyzerEndpoint,
  putAnalyzerEndpointKey: mockPutAnalyzerEndpointKey,
  acknowledgeDroppedEndpointEntries: mockAcknowledgeDroppedEndpointEntries,
  getAppInfo: mockGetAppInfo,
  getUpdateStatus: mockGetUpdateStatus,
  checkCompanionApk: mockCheckCompanionApk,
  dismissWhatsNew: mockDismissWhatsNew,
  upgradeStage: mockUpgradeStage,
  upgradeApply: mockUpgradeApply,
  upgradeAbort: mockUpgradeAbort,
  upgradeState: mockUpgradeState,
  testSyncFolderPath: mockTestSyncFolderPath,
  getLibrary: mockGetLibrary,
  getSeriesMemory: async (a: string, s: string) => MOCK_SERIES_MEMORY[`${a}::${s}`],
  getVoices: mockGetVoices,
  setVoicePin: mockSetVoicePin,
  getBaseVoices: mockGetBaseVoices,
  setVoiceOverride: mockSetVoiceOverride,
  setVoiceOverrideLinked: mockSetVoiceOverrideLinked,
  setCastTier: mockSetCastTier,
  getBookState: mockGetBookState,
  putBookState: mockPutBookState,
  getListenProgress: mockGetListenProgress,
  putListenProgress: mockPutListenProgress,
  putListenStats: mockPutListenStats,
  getLibraryStats: mockGetLibraryStats,
  getContinueListening: mockGetContinueListening,
  setShelfStatus: mockSetShelfStatus,
  findCoverCandidates: mockFindCoverCandidates,
  setCover: mockSetCover,
  removeCover: mockRemoveCover,
  setDesignedCover: mockSetDesignedCover,
  getCoverMeta: mockGetCoverMeta,
  uploadCover: mockUploadCover,
  findStagedCoverCandidates: mockFindStagedCoverCandidates,
  stagedCoverPreviewUrl: mockStagedCoverPreviewUrl,
  stagedDesignedPreviewUrl: mockStagedDesignedPreviewUrl,
  uploadStagedCover: mockUploadStagedCover,
  probeStagedPreview: mockProbeStagedPreview,
  patchCoverFraming: mockPatchCoverFraming,
  getAnalysisState: mockGetAnalysisState,
  getBookBusy: mockGetBookBusy,
  getActiveAnalyses: mockGetActiveAnalyses,
  getDroppedQuotes: mockGetDroppedQuotes,
  importManuscript: mockImportManuscript,
  confirmBook: mockConfirmBook,
  uploadManuscript: mockUploadManuscript,
  analyseManuscript: mockAnalyseManuscript,
  matchVoices: mockMatchVoices,
  mergeCharacters: mockMergeCharacters,
  listMergeSuggestions: mockListMergeSuggestions,
  acceptMergeSuggestion: mockAcceptMergeSuggestion,
  dismissMergeSuggestion: mockDismissMergeSuggestion,
  seriesPatchCharacter: mockSeriesPatchCharacter,
  unlinkAlias: mockUnlinkAlias,
  addAlias: mockAddAlias,
  repointAlias: mockRepointAlias,
  generateVoiceStyle: mockGenerateVoiceStyle,
  generateAllVoiceStyles: mockGenerateAllVoiceStyles,
  fetchDesignedPersona: mockFetchDesignedPersona,
  designQwenVoice: mockDesignQwenVoice,
  detectEmotions: mockDetectEmotions,
  detectInstruct: mockDetectInstruct,
  reviewScript: mockReviewScript,
  cancelScriptReview: mockCancelScriptReview,
  attachScriptReview: mockAttachScriptReview,
  getScriptReviewState: mockGetScriptReviewState,
  discardScriptReview: mockDiscardScriptReview,
  resolveScriptReviewOps: mockResolveScriptReviewOps,
  patchScriptReviewSelection: mockPatchScriptReviewSelection,
  removeQwenVariant: mockRemoveQwenVariant,
  promoteQwenVoice: mockPromoteQwenVoice,
  discardQwenPreview: mockDiscardQwenPreview,
  overrideLibraryCast: mockOverrideLibraryCast,
  getSeriesRoster: mockGetSeriesRoster,
  getSeriesCast: mockGetSeriesCast,
  linkPriorCharacter: mockLinkPriorCharacter,
  notLinkedTo: mockNotLinkedTo,
  removeNotLinkedTo: mockRemoveNotLinkedTo,
  declineVoiceLink: mockDeclineVoiceLink,
  copyVoice: mockCopyVoice,
  rejectOrphanMatch: mockRejectOrphanMatch,
  undoRejectOrphanMatch: mockUndoRejectOrphanMatch,
  linkOrphanMatch: mockLinkOrphanMatch,
  addFromSeriesRoster: mockAddFromSeriesRoster,
  createCharacter: mockCreateCharacter,
  deleteBook: mockDeleteBook,
  reparseBook: mockReparseBook,
  loadSample: mockLoadSample,
  replaceManuscript: mockReplaceManuscript,
  setChapterExcluded: mockSetChapterExcluded,
  setChapterHeld: mockSetChapterHeld,
  renameChapter: mockRenameChapter,
  mergeChapters: mockMergeChapters,
  splitChapter: mockSplitChapter,
  reorderChapters: mockReorderChapters,
  excludeChapters: mockExcludeChapters,
  refreshChapterTitles: mockRefreshChapterTitles,
  runAnalysisForChapters: mockRunAnalysisForChapters,
  getVoiceSample: mockGetVoiceSample,
  getBaseVoiceSample: mockGetBaseVoiceSample,
  streamGeneration: mockStreamGeneration,
  streamSplice: mockStreamSplice,
  streamQaRepair: mockStreamQaRepair,
  pauseGeneration: mockPauseGeneration,
  pauseAnalysis: mockPauseAnalysis,
  startCastDesign: mockStartCastDesign,
  subscribeCastDesign: mockSubscribeCastDesign,
  getCastDesignStatus: mockGetCastDesignStatus,
  pauseCastDesign: mockPauseCastDesign,
  startSingleDesign: mockStartSingleDesign,
  subscribeSingleDesign: mockSubscribeSingleDesign,
  getSingleDesignStatus: mockGetSingleDesignStatus,
  getSidecarHealth: mockGetSidecarHealth,
  installWhisper: mockInstallWhisper,
  getModelInventory: mockGetModelInventory,
  removeModel: mockRemoveModel,
  getGpuQueueState: mockGetGpuQueueState,
  getGpuTripStatus: mockGetGpuTripStatus,
  getDiagnostics: mockGetDiagnostics,
  getSetupReadiness: mockGetSetupReadiness,
  getModelsStatus: mockGetModelsStatus,
  completeSetup: mockCompleteSetup,
  getTourStatus: mockGetTourStatus,
  completeTour: mockCompleteTour,
  runSmokeTest: mockRunSmokeTest,
  getOllamaHealth: mockGetOllamaHealth,
  loadSidecar: mockLoadSidecar,
  unloadSidecar: mockUnloadSidecar,
  loadAnalyzer: mockLoadAnalyzer,
  unloadAnalyzer: mockUnloadAnalyzer,
  getWorkspaceInfo: mockGetWorkspaceInfo,
  getWorkspaceChangelog: mockGetWorkspaceChangelog,
  createBookExport: mockCreateBookExport,
  getBookExport: mockGetBookExport,
  listBookExports: mockListBookExports,
  cancelBookExport: mockCancelBookExport,
  createBookShareLink: mockCreateBookShareLink,
  exportPortable: mockExportPortable,
  importPortable: mockImportPortable,
  getExportLanUrls: mockGetExportLanUrls,
  createPairSession: mockCreatePairSession,
  createDevicePairSession: mockCreateDevicePairSession,
  listDevices: mockListDevices,
  revokeDevice: mockRevokeDevice,
  regenerateLanCert: mockRegenerateLanCert,
  getLanCertStatus: mockGetLanCertStatus,
  redeemBrowserPair: mockRedeemBrowserPair,
  getChapterAudio: mockGetChapterAudio,
  getChapterAudioPrevious: mockGetChapterAudioPrevious,
  acceptRevision: async ({
    bookId,
    revisionId,
    selection,
  }: {
    bookId: string;
    revisionId: string;
    selection?: Record<number, 'A' | 'B'>;
  }): Promise<RevisionsState> => {
    await wait(100);
    return mockAcceptRevision(bookId, revisionId, selection);
  },
  rejectRevision: async ({
    bookId,
    revisionId,
  }: {
    bookId: string;
    revisionId: string;
  }): Promise<RevisionsState> => {
    await wait(100);
    return mockRejectRevision(bookId, revisionId);
  },
  dismissDrift: async ({
    bookId,
    driftId,
  }: {
    bookId: string;
    driftId: string;
  }): Promise<RevisionsState> => {
    await wait(60);
    return mockDismissDrift(bookId, driftId);
  },
  restorePreviousUnrecorded: async ({
    bookId,
    chapterId,
  }: {
    bookId: string;
    chapterId: number;
  }): Promise<'restored' | 'none'> => {
    await wait(60);
    return mockRestoreUnrecorded(bookId, chapterId);
  },
  pollRevisions: mockPollRevisions,
  /* Plan 83 — mock fans out via the existing single-book mock for each id.
     Real server runs the per-book helper in parallel; the mock can do the
     same with no rate concerns since it's all in-memory. */
  pollRevisionsBulk: async ({
    bookIds,
  }: {
    bookIds: string[];
  }): Promise<BulkRevisionsResponse> => {
    const entries = await Promise.all(
      bookIds.map(async (bookId) => [bookId, await mockPollRevisions({ bookId })] as const),
    );
    const byBookId: Record<string, RevisionsResponse> = {};
    for (const [id, r] of entries) byBookId[id] = r;
    return { byBookId };
  },
  /* Plan 86 — mock returns an empty worktrees list. Production gets
     this same shape via the real api when NODE_ENV !== 'production'. */
  getWorktrees: async (): Promise<{
    worktrees: Array<{
      path: string;
      branch: string | null;
      head: string | null;
      ports: Record<string, string>;
      vitePort: number;
      alive: boolean;
    }>;
  }> => {
    return { worktrees: [] };
  },
  /* Mock has no live pipeline (liveBatchRtf stays null), but ships a small
     deterministic history with a deliberately rising rtf (newest-first) so the
     dev Worktrees throughput table + deterioration tint are exercisable under
     VITE_USE_MOCKS. Fixed ISO timestamps (no Date.now()) keep snapshots stable. */
  getGenerationStats: async (): Promise<GenerationStatsResponse> => {
    /* Sub-realtime overall (the top-bar Admin pill renders the rollup figure in
       every mock capture, and the old 1.6 was routinely misread as a "v1.6.0"
       version stamp — while also posing generation as slower than realtime),
       with the newest two chapters still >1 so the deterioration tint stays
       exercisable. Mirrored by getResourceTelemetry's records below. */
    const recentChapters = [1.31, 1.12, 0.94, 0.82, 0.71, 0.62, 0.54].map((rtf, i) => ({
      chapterId: 7 - i,
      title: `Chapter ${7 - i}`,
      bookId: 'mock-book',
      modelKey: 'qwen3-tts',
      rtf,
      // Newest-first: index 0 is newest → lowest QA cost (post-fix).
      rerecordRtf: [0.02, 0.05, 0.4, 0.7, 0.9, 1.1, 1.3][i] ?? null,
      verifyRtf: 0.1,
      audioSec: 600,
      synthSec: Math.round(600 * rtf),
      // Newest-first: index 0 is the latest. 9-minute spacing, fixed base.
      at: new Date(Date.parse('2026-06-01T09:00:00Z') + (6 - i) * 9 * 60_000).toISOString(),
    }));
    /* Rollup computed FROM the rows so the summary strip can never contradict
       the chapter table rendered beside it — including the chapter rate, which
       falls out of the rows' fixed timestamp spacing. */
    const audioSec = recentChapters.reduce((s, c) => s + c.audioSec, 0);
    const synthSec = recentChapters.reduce((s, c) => s + c.synthSec, 0);
    const spanHours =
      (Date.parse(recentChapters[0].at) - Date.parse(recentChapters[recentChapters.length - 1].at)) /
      3_600_000;
    return {
      chapters: recentChapters.length,
      audioSec,
      synthSec,
      rtf: Math.round((synthSec / audioSec) * 100) / 100,
      xRealtime: Math.round((audioSec / synthSec) * 100) / 100,
      chaptersPerHour: Math.round(((recentChapters.length - 1) / spanHours) * 10) / 10,
      last: null,
      updatedAt: recentChapters[0].at,
      liveBatchRtf: null,
      lastBatchRtf: null,
      batchesInWindow: 0,
      batchUpdatedAt: null,
      recentChapters,
    };
  },
  /* fs-20 — mock per-run resource telemetry. Mirrors the throughput mock's
     newest-first shape; VRAM climbs slightly across the run so the trend
     panel's sparkline has a visible slope in mock mode. */
  getResourceTelemetry: async (limit?: number): Promise<{ records: ResourceTelemetryRecord[] }> => {
    /* Newest-first; the first three rows come from a second book so the Admin
       panel's per-book grouping has more than one group to render in mock mode. */
    const books = [
      { bookId: 'mock-book-the-drowning-bell', bookTitle: 'The Drowning Bell' },
      { bookId: 'mock-book-the-drowning-bell', bookTitle: 'The Drowning Bell' },
      { bookId: 'mock-book-the-drowning-bell', bookTitle: 'The Drowning Bell' },
      { bookId: 'mock-book-unlocked', bookTitle: 'The Floodmark' },
      { bookId: 'mock-book-unlocked', bookTitle: 'The Floodmark' },
      { bookId: 'mock-book-unlocked', bookTitle: 'The Floodmark' },
      { bookId: 'mock-book-unlocked', bookTitle: 'The Floodmark' },
    ];
    // Same per-chapter rtf trend as getGenerationStats above — one story.
    const records: ResourceTelemetryRecord[] = [1.31, 1.12, 0.94, 0.82, 0.71, 0.62, 0.54].map(
      (rtf, i) => ({
        at: new Date(Date.parse('2026-06-01T09:00:00Z') + (6 - i) * 9 * 60_000).toISOString(),
        bookId: books[i].bookId,
        bookTitle: books[i].bookTitle,
        chapterId: 7 - i,
        title: `Chapter ${7 - i}`,
        modelKey: 'qwen3-tts-0.6b',
        rtf,
        // Newest-first: index 0 is newest → lowest QA cost (post-fix), matching
        // the getGenerationStats mock's rerecordRtf story.
        rerecordRtf: [0.02, 0.05, 0.4, 0.7, 0.9, 1.1, 1.3][i] ?? null,
        audioSec: 600,
        wallSec: Math.round(600 * rtf),
        vramReservedMb: 3000 + i * 120,
        vramTotalMb: 8192,
        committedHostMb: 4000 + i * 200,
      }),
    );
    return { records: limit != null ? records.slice(0, limit) : records };
  },
  getAnalyzerStats: async (limit?: number): Promise<{ records: AnalyzerEvalRecord[] }> => {
    const base = [29.4, 28.9, 27.4, 26.0, 25.3, 24.1];
    const records: AnalyzerEvalRecord[] = base.map((tps, i) => ({
      at: new Date(Date.now() - i * 60_000).toISOString(),
      manuscriptId: 'mock-nd', bookTitle: 'Ночной дозор', model: 'qwen36-castwright:latest',
      stage: i % 3 === 0 ? 'stage1-ch' : 'stage2-ch', chapterId: base.length - i,
      evalTokS: tps, promptTokS: tps * 12, evalCount: 1800, loadMs: i === 4 ? 610 : 0,
      subCalls: i % 3 === 0 ? 1 : 3, chunkCount: i % 3 === 0 ? null : 3, outcome: 'ok',
    }));
    return { records: limit != null ? records.slice(0, limit) : records };
  },
  getConfig: mockGetConfig,
  putConfig: mockPutConfig,
  resetConfig: mockResetConfig,
  cleanupEnvKnobs: mockCleanupEnvKnobs,
  getPrompt: mockGetPrompt,
  putPrompt: mockPutPrompt,
  resetPrompt: mockResetPrompt,
  restartSidecar: mockRestartSidecar,
  getGpuDevices: mockGetGpuDevices,
  getAnalyzerModels: mockGetAnalyzerModels,
  testAnalyzerModel: mockTestAnalyzerModel,
  previewAnalyzerEndpointModels: mockPreviewAnalyzerEndpointModels,
  getAnalyzerDevice: mockGetAnalyzerDevice,
  getAnalyzerGpuSplit: mockGetAnalyzerGpuSplit,
  getQaReport: mockGetQaReport,
  resumeScoring: mockResumeScoring,
  listVoiceLibrary: mockListVoiceLibrary,
  patchVoiceLibrary: mockPatchVoiceLibrary,
  retryCloneEngine: mockRetryCloneEngine,
  deleteVoiceLibrary: mockDeleteVoiceLibrary,
  designLibraryVoice: mockDesignLibraryVoice,
  redesignLibraryVoice: mockRedesignLibraryVoice,
  promoteLibraryRedesign: mockPromoteLibraryRedesign,
  discardLibraryRedesign: mockDiscardLibraryRedesign,
  promoteToLibrary: mockPromoteToLibrary,
  assignLibraryVoice: mockAssignLibraryVoice,
  unassignLibraryVoice: mockUnassignLibraryVoice,
  sampleLibraryVoice: mockSampleLibraryVoice,
  cloneVoiceSample: mockCloneVoiceSample,
  cloneVoice: mockCloneVoice,
  revokeVoiceLibraryEntry: mockRevokeVoiceLibraryEntry,
};

export type __MockApi = typeof mock;
export type __RealApi = typeof real;

/* fs-20 — re-export so the Admin trend panel + its tests import the telemetry
   record type from the same `../lib/api` surface as the other admin types. */
export type { ResourceTelemetryRecord, AnalyzerEvalRecord } from './types';
/* #3141 step 5 — re-export so tests can type analyseManuscript's mock return
   from the same `../lib/api` surface instead of reaching into `./types`. */
export type { AnalyseResponse } from './types';
/* Device-auth — re-export so consumers import from one surface. */
export type { PublicDevice } from './types';
/* Re-export config types so the config slice + view import from a single source. */
export type {
  ConfigResponse,
  ConfigValues,
  KnobDescriptor,
  ConfigGroup,
  PromptState,
} from './types';

/** One finished chapter's own throughput, for the dev Worktrees throughput
    table. `rtf` is synth-wall ÷ audio (< 1 = faster than realtime) or null when
    the chapter produced no audio. Mirrors the server's `ChapterThroughputRecord`. */
export interface RecentChapter {
  chapterId: number | string;
  title: string | null;
  bookId: string | null;
  modelKey: string | null;
  rtf: number | null;
  /** B1 — QA re-record wall ÷ audio (the cost the gate fixes move). null for
      multi-worker runs. */
  rerecordRtf: number | null;
  /** B1 — always-on verify floor (transcribe + embed) ÷ audio. null as above.
      Carried for the API/history ring; not yet rendered as its own column. */
  verifyRtf: number | null;
  audioSec: number;
  synthSec: number;
  at: string;
}

/** Live generation-throughput snapshot — mirrors the server's
    `generation-stats` accumulator. Backs the dev top-bar RTF pill. */
export interface GenerationStatsResponse {
  chapters: number;
  audioSec: number;
  synthSec: number;
  /** synth-wall ÷ audio over the rolling window (< 1 = faster than realtime). */
  rtf: number | null;
  /** audio ÷ synth-wall — the "Nx realtime" figure. */
  xRealtime: number | null;
  chaptersPerHour: number | null;
  last: {
    chapterId: number | string;
    rtf: number;
    audioSec: number;
    synthSec: number;
    at: string;
  } | null;
  updatedAt: string | null;
  /** Aggregate rtf over the recent-batch window — the LIVE figure that moves
      mid-chapter (< 1 = faster than realtime). null when no batch is recent. */
  liveBatchRtf: number | null;
  /** The single most-recent batch's rtf. */
  lastBatchRtf: number | null;
  batchesInWindow: number;
  batchUpdatedAt: string | null;
  /** Recent finished chapters, NEWEST-FIRST, capped server-side. Survives the
      rolling-window idle reset — backs the dev Worktrees throughput table. */
  recentChapters: RecentChapter[];
}

export const api = USE_MOCKS ? mock : real;
export type Api = typeof api;
