import type { components, paths as ApiPaths } from './api-types';

export type Character = components['schemas']['Character'] & {
  matchFactors?: components['schemas']['MatchFactor'][];
  /* Provenance stamped by GET /api/books/:bookId/series-cast onto every
     sibling character so the rebaseline modal knows which book a row came
     from (the open/anchor book's own rows carry neither field). Used by
     mergeSeriesCast for the notLinkedTo guard + the approve home-book.
     `sourceBookLanguage` comes with them and is declared in openapi.yaml. */
  sourceBookId?: string;
  sourceBookTitle?: string;
  /* #6604 — what tells merged rows apart: two can share `id`. Set by mergeSeriesCast, never saved. */
  rowKey?: string;
  /* #6604 — set by mergeSeriesCast on a merged row, never saved. */
  someWithoutVoice?: true;
  voicesDifferNoneHere?: true;
  clonedNoneHere?: true;
  linkedVoiceOnly?: true;
  /** #7100 - with `linkedVoiceOnly`: the voice's book is listed, but is of another language. */
  linkedOtherLanguage?: true;
  keepsClone?: true;
  /* #6604 — also from mergeSeriesCast: the characters a merged row stands for, its first one
     first, and the ones on other rows whose voice an approve of it changes too, or already a
     new design for it, before any approve. */
  members?: Character[];
  alsoReaches?: Character[];
  /** #7100 - members not written for their language that follow the voice through their link: of
      the carried voice, and of a new design. */
  linkedFollow?: Character[];
  linkedFollowNewDesign?: Character[];
  /** #7053 - the languages the carried design is for; none means every book. */
  designLanguages?: string[];
  designReaches?: Character[];
};
/* `phase` is a UI-only sub-state set from the `chapter_assembling`,
   `chapter_verifying`, `chapter_recovering`, and `chapter_preparing_voice` SSE
   ticks. It lets the Generate view distinguish "synthesising sentences" from
   the short disk-write phase (`assembling`) between the last group and
   chapter_complete, the post-synthesis ASR content-QA pass (`verifying`,
   srv-31), a mid-render sidecar recycle/respawn ride-out (`recovering`, Wave 3
   C2), and the cloned/designed voice resolver pre-pass re-deriving/self-
   healing a voice before synth starts (`preparing-voice`, #1813) — so the bar
   doesn't appear stuck at 99 % and none of these healthy waits reads as a
   silent stall. Not part of the wire schema.

   `lufs` is a UI-only mirror of the chapter's EBU R128 sidecar payload
   (plan 71). Hydrated lazily from the book-state endpoint's per-chapter
   `chapterLufs` map and from the chapter-audio meta endpoint on per-row
   playback. Absent → no loudnorm pass has landed for this chapter (legacy
   / disabled / silent-source). `null` distinguishes "fetched but no data"
   from "not fetched yet". See plan 77 for the report-card consumer. */
export type Chapter = components['schemas']['Chapter'] & {
  phase?: 'assembling' | 'verifying' | 'recovering' | 'preparing-voice' | null;
  lufs?: components['schemas']['ChapterLoudness'] | null;
  /* fs-13 — accumulated SET (as a Redux-serialisable array) of manuscript
     sentence ids whose same-speaker group has COMPLETED during the live run.
     Unioned from each progress tick's `completedSentenceIds`; cleared when the
     chapter (re)starts. Lets the Generate view derive each character's EXACT
     done count under out-of-order completion (poolWidth > 1 + Qwen batching)
     instead of approximating from the chapter-wide `currentLine` count.
     UI-only / not persisted. Absent → fall back to the `currentLine`
     approximation (older server, or before the first completion tick). */
  completedSentenceIds?: number[];
  /* #1813 — the character named by the most recent `chapter_preparing_voice`
     tick, so the `preparing-voice` phase's caption can resolve a display name
     via `findChar` the same way the live "Synthesising …" caption does.
     UI-only / not persisted; only meaningful while `phase === 'preparing-
     voice'`. */
  preparingVoiceCharacterId?: string | null;
};

/* Sentence follows the OpenAPI spec; the optional `confidence` is a UI-only
   field used by ManuscriptView to flag low-confidence speaker attributions. */
export type Sentence = components['schemas']['Sentence'] & {
  confidence?: number;
};
/* fs-25 — per-quote delivery emotion enum (source of truth: openapi → api-types). */
export type Emotion = components['schemas']['Emotion'];
export type Revision = components['schemas']['Revision'];
/* Plan 77 — EBU R128 loudness sidecar payload, surfaced on the
   ChapterAudio meta endpoint and in the book-state response's
   per-chapter `chapterLufs` map. Persisted disk shape lives at
   <bookDir>/audio/<slug>.lufs.json (plan 71). Field names are stable
   contract with the sidecar JSON. Consumers MUST gate drift comparisons
   on measurement PROVENANCE (`measurementSource`, plan 274), not on
   `twoPass` — `twoPass` only says which loudnorm pass ran, not whether
   the figures are a real measurement; see `classifyDrift` in
   loudness-report.tsx. */
export type ChapterLoudness = components['schemas']['ChapterLoudness'];
/* srv-27 — advisory post-synthesis audio QA verdict. */
export type ChapterQaVerdict = components['schemas']['ChapterQaVerdict'];
/* fs-20 — per-run resource telemetry record (admin trend panel). */
export type ResourceTelemetryRecord = components['schemas']['ResourceTelemetryRecord'];
export type DriftEvent = components['schemas']['DriftEvent'];
export type TimelineEntry = components['schemas']['TimelineEntry'];
export type MatchFactor = components['schemas']['MatchFactor'];
/* #3436 -- `book-busy` is CLIENT-synthesised: api.ts turns the server's 409 `book_busy` render
   refusal into a `chapter_failed` tick carrying it, so the queue dispatcher can tell "the book is
   being analysed" from a real failure. `queue-paused` (#6598) is the same for a 409 `queue_paused`.
   `connection-lost` (#6598) says that the request got no answer, or the answer broke off, so nobody
   knows whether the server renders. The server emits none of them, so they are not in the OpenAPI `FailureCode` enum. */
export type NotAChapterFailure = 'book-busy' | 'queue-paused' | 'connection-lost';
export type GenerationTick = Omit<components['schemas']['GenerationTick'], 'errorCode'> & {
  errorCode?: components['schemas']['FailureCode'] | NotAChapterFailure;
  /** #6724 — set by the stream runner, not the server: a finished chapter
      replayed as the stream opened, which this tab already showed as done. */
  replayed?: boolean;
};
export type ChapterAudio = components['schemas']['ChapterAudio'];
export type UploadResponse = components['schemas']['UploadResponse'];
export type AnalyseResponse = components['schemas']['AnalyseResponse'];
export type VoiceMatchResponse = components['schemas']['VoiceMatchResponse'];
export type RevisionsResponse = components['schemas']['RevisionsResponse'];
export type RevisionsState = components['schemas']['RevisionsState'];
export type BulkRevisionsResponse = components['schemas']['BulkRevisionsResponse'];
/** Plan 285 — the A/B review intent a queue entry / generation request carries. */
export type ReviewRequest = components['schemas']['ReviewRequest'];
export type VoiceSample = components['schemas']['VoiceSample'];
export type VoiceSampleRequest = components['schemas']['VoiceSampleRequest'];
export type TtsModelKey = NonNullable<VoiceSampleRequest['modelKey']>;

/* ── App-domain types not modelled in the OpenAPI spec ────────────────── */

/** Analyzer eval-rate telemetry row (server: analyzer-eval-stats.ts). One per
    (manuscript, chapter, analysis pass). Hand-kept mirror — not OpenAPI-gen. */
export interface AnalyzerEvalRecord {
  at: string;
  manuscriptId: string;
  bookTitle: string | null;
  model: string;
  stage: string;
  chapterId: number | 'book';
  evalTokS: number | null;
  promptTokS: number | null;
  evalCount: number;
  loadMs: number;
  subCalls: number;
  chunkCount: number | null;
  outcome: 'ok' | 'failed';
}

/* Named palette keys live in src/lib/colors.ts (CHAR_COLORS). Widened to
   string because the analysis backend emits 30 procedural slot names
   (`slot-4`..`slot-30`) — see colors.ts CHARACTER_SLOTS and the server's
   assignPaletteColors in server/src/routes/analysis.ts. */
export type CharColor = string;

/* The OpenAPI generator widens `gradient` to `string[]`, but our render code
   relies on the tuple shape `[string, string]`. Override that one field so
   the type matches reality. */
/** #6259 — the voice of one cast row as a render sees it (lib/saved-voices.ts). */
export type CastVoice = components['schemas']['CastVoice'];

export type Voice = Omit<components['schemas']['Voice'], 'gradient'> & {
  gradient: [string, string];
};
export type VoiceLibraryResponse = { voices: Voice[] };

/* Base-voice catalog — the unmodified speakers each TTS engine exposes.
   Used by the Voices view's "Base voices" tab and the Profile Drawer's
   override picker. The (engine, name) pair is the stable identity; the
   server uses it to route a raw audition or to apply a per-cast override
   to chapter synthesis (see `pickVoiceForEngine`). */
export type BaseVoice = components['schemas']['BaseVoice'];
export type BaseVoiceCatalog = components['schemas']['BaseVoiceCatalog'];
export type TtsEngine = NonNullable<BaseVoice['engine']>;

/* User-level account defaults + non-secret server overrides. Mirrors the
   /api/user/settings response. Read-only fields (apiKeyStatus, workspaceRoot,
   workspaceSource) come from the server's env layer and can't be edited
   through the PUT endpoint. */
/* srv-2 — per-book state.json auto-backup preferences. Declared as an
   intersection on top of the generated schema so the three optional fields
   are available to the slice + Account view even before `openapi:types`
   regenerates `api-types.ts`. Mirrors the server's userSettingsSchema. */
export type BackupCadence = 'daily' | 'weekly';
/* #3084 — `analysisEngine` is the OpenAPI-generated persisted enum (`'local' | 'gemini' | 'openai'`);
   saving an endpoint model id as the default analysis model saves 'openai' with it. */
export type UserSettings = components['schemas']['UserSettings'] & {
  backupEnabled?: boolean;
  backupCadence?: BackupCadence;
  backupRetention?: number;
};
export type UserSettingsPatch = components['schemas']['UserSettingsPatch'] & {
  backupEnabled?: boolean;
  backupCadence?: BackupCadence;
  backupRetention?: number;
};
export type AnalyzerCatalog = components['schemas']['AnalyzerCatalog'];
export type AnalyzerCatalogGroup = components['schemas']['AnalyzerCatalogGroup'];
export type AnalyzerCatalogEntry = components['schemas']['AnalyzerCatalogEntry'];
export type ModelCapabilityRecord = components['schemas']['ModelCapabilityRecord'];
export type AnalyzerModelTestRequest = components['schemas']['AnalyzerModelTestRequest'];
export type AnalyzerEndpointModelsPreviewRequest = components['schemas']['AnalyzerEndpointModelsPreviewRequest'];
export type AnalyzerEndpointModelsPreview = components['schemas']['AnalyzerEndpointModelsPreview'];
export type StructuredOutputMode = AnalyzerCatalogEntry['structuredOutput']['mode'];

/* #3084 — analyzer endpoints (generated shapes). */
export type AnalyzerEndpoint = components['schemas']['AnalyzerEndpoint'];
export type AnalyzerEndpointInput = components['schemas']['AnalyzerEndpointInput'];
export type AnalyzerEndpointKeyStatus = components['schemas']['AnalyzerEndpointKeyStatus'];
export type AnalyzerEndpointDetectRequest = components['schemas']['AnalyzerEndpointDetectRequest'];
export type AnalyzerEndpointDetectResult = components['schemas']['AnalyzerEndpointDetectResult'];

/* srv-2 — one auto-backup snapshot of a book's state.json, newest first.
   Mirrors server/src/routes/backup.ts BackupSnapshot. */
export interface BackupSnapshot {
  file: string;
  sizeBytes: number;
  createdAt: string;
  otherImport?: boolean;
}

export interface Book {
  id: string;
  title: string;
  author: string;
  series: string;
  status: 'generating' | 'complete' | 'cast_pending' | 'analysing';
  progress?: number;
  chapterCount: number | null;
  completedChapters?: number;
  characterCount: number | null;
  voiceCount: number | null;
  matchedFromLibrary?: number;
  runtime?: string;
  lastWorkedOn: string;
  coverGradient: [string, string];
  pinned?: boolean;
  /** fs-2 — BCP-47 book language ('en' default). Drives the library language
      badge + filter pill. Always present on the wire (server pads to 'en'). */
  language?: string;
}

/* ── Import + confirm-metadata flow ───────────────────────────────────── */

export interface ImportCandidate {
  tempId: string;
  format: UploadResponse['format'];
  title: string;
  author: string | null;
  series: string | null;
  seriesPosition: number | null;
  /* Bug B: true when series came from a title-parenthetical heuristic
     rather than authoritative metadata. Drives the "auto-extracted from
     title — verify" chip on the confirm screen. Optional because older
     server builds (pre-Bug-B) don't emit it. */
  seriesFromTitle?: boolean;
  /* #4013 — the EPUB carries its own cover, staged as the `embedded` preview. */
  hasEmbeddedCover?: boolean;
  sourceText: string;
  wordCount: number;
  byteSize: number;
  /** fs-41/fs-50 — server-detected BCP-47 language (always set since seam 2). */
  language?: string;
  /** Whether the detected language is supported (false ⇒ detected-but-unsupported). */
  languageSupported?: boolean;
  /* #2276 — true when `language` is a confidence-floor guess (no majority
     across body chapters, or too little text to corroborate itself) rather
     than a genuine decision. `languageSupported` can't distinguish these —
     a guess and a real decision can both land on the same supported
     language. Optional because older server builds don't emit it. */
  languageFallback?: boolean;
  /** Languages offered in the confirm selector (registry-supplied). */
  supportedLanguages?: Array<{ code: string; label: string }>;
  /* Per-chapter wordCount is what powers the confirm view's auto-suggest
     heuristic (front-matter detection by length). Optional because older
     server builds didn't expose it. isLikelyFrontMatter is server-computed
     since seam 3b (title-union OR wordCount ≤ 150); optional so older server
     builds stay compatible. */
  chapters: Array<{
    id: number;
    title: string;
    wordCount?: number;
    isLikelyFrontMatter?: boolean;
    /* Server field `paragraphsMerged` (#2254): true only for a notice-language
       chapter whose imported body is degraded; absent otherwise. */
    paragraphsMerged?: boolean;
  }>;
}

export interface ImportResponse {
  tempId: string;
  /* Answered beside the candidate, not inside it (server/src/routes/import.ts). */
  hasEmbeddedCover?: boolean;
  candidate: Omit<ImportCandidate, 'tempId'>;
}

/* fs-1 — GET /api/info: version + schema + what's-new state. */
export interface AppInfo {
  appVersion: string;
  sidecarVersion: string | null;
  schemas: Record<string, number>;
  lastSeenAppVersion: string | null;
  showWhatsNew: boolean;
  releaseNotes: string;
  /* ops-2 — true when the server runs in a container, where the in-app updater
     is off. Optional: absent on an older server. */
  container?: boolean;
  /* #6595 — true on an install with no releases/ layout, where the in-app
     updater is off too. Optional: absent on an older server. */
  plainFolder?: boolean;
  /* fs-43 — host hardware for the "Will it run on my machine?" panel
     (server-sourced; optional, absent on an older server). */
  hardware?: {
    platform: string;
    arch: string;
    appleSilicon: boolean;
    label: string;
  };
  /* side-14 — per-engine device ground-truth from the sidecar (null while the
     sidecar's startup probe is pending or the sidecar is down) + the engine
     the server resolves as the current default. Optional: absent on an older
     server. */
  devices?: {
    kokoro: 'cuda' | 'rocm' | 'directml' | 'mps' | 'cpu' | null;
    coqui: 'cuda' | 'rocm' | 'directml' | 'mps' | 'cpu' | null;
    qwen: 'cuda' | 'rocm' | 'directml' | 'mps' | 'cpu' | null;
  } | null;
  devicesState?: 'pending' | 'ready' | 'error' | null;
  activeEngine?: string;
  /* side-14 child — real-session CUDA self-test result for Kokoro's first
     load. null means "not yet checked" (sidecar down, predates the field, or
     hasn't run the self-test yet) — not a warning state. false means CUDA was
     configured/requested but did not land in the real Kokoro session. */
  cudaVerified?: boolean | null;
  cudaVerificationDetail?: string | null;
  /* #6170 — why Kokoro runs on the CPU; null when it does not, absent on an older server. */
  kokoroCpuReason?: 'no-build' | 'not-installed' | 'not-working' | null;
  /* fe-27 — in-app update notifier. Server-sourced (cached GitHub-Releases
     check, non-blocking). updateAvailable is null while the check is cold or
     the source is unreachable; absent on an older server. */
  updateAvailable?: boolean | null;
  latestVersion?: string | null;
  /* #3713 — duplicate-bookId repairs the server made at startup. Folders are
     relative to the books root; keptFolder kept the id, reassignedFolder got
     newBookId. Empty when nothing was repaired; absent on an older server. */
  duplicateBookIdRepairs?: Array<{
    previousBookId: string;
    newBookId: string;
    keptFolder: string;
    reassignedFolder: string;
    /* The re-minted twin's manuscriptId before the repair when it differed from
       every twin's, so an open tab can tell it holds that twin; null when shared. */
    reassignedManuscriptId?: string | null;
  }>;
  /* #3713 — the value a page loaded now sends as X-Repair-Epoch on its writes; null when no
     repaired id is gated. Read once at page load (lib/repair-epoch.ts), never from a later poll. */
  repairEpoch?: string | null;
}

/* Result of the "is a newer release available?" check for the Account →
   Application updates card. FAIL-OPEN: `reachable: false` means the release
   source couldn't be reached (private repo / offline / rate-limited) — the
   card then shows only the running version, never an error. */
export interface UpdateStatus {
  reachable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  url: string | null;
}

/* Interim companion-app distribution — availability of the packaged Android
   APK served by GET /api/companion/apk. The Listen-tab banner probes this
   (HEAD) and shows a "Download .apk" button only when `available`. */
export interface CompanionApkAvailability {
  available: boolean;
  sizeBytes: number | null;
}

/* fs-1 — POST /api/upgrade/stage result. */
export interface UpgradeStageResult {
  candidateVersion: string;
  runningVersion: string;
  reqHash: string | null;
  requiresPipInstall: boolean;
  isDowngrade: boolean;
  /** Candidate equals the running version; the server refuses to apply it (409). */
  isSameVersion?: boolean;
}

export type UpgradePhase = 'idle' | 'staged' | 'applying' | 'restarting' | 'error';

/* fs-1 — GET /api/upgrade/state. */
export interface UpgradeStatePayload {
  phase: UpgradePhase;
  candidateVersion?: string;
  error?: string;
  busy: boolean;
  busyReason?: { generationBooks: string[]; analysisManuscripts: string[] };
}

export interface ConfirmBookRequest {
  tempId: string;
  author: string;
  series: string;
  seriesPosition: number | null;
  title: string;
  isStandalone: boolean;
  /* fs-2 — BCP-47 manuscript language chosen at confirm (auto-detected,
     user-overridable). Persisted to BookStateJson.language. Defaults 'en'. */
  language?: string;
  /* Slugs (server-derived `${id-pad}-${slug(title)}`) for chapters the
     user pre-excluded from analysis at the confirm stage. The server
     re-derives the same slug from its parsed chapter list and matches. */
  excludedSlugs?: string[];
  /* #4013 — the cover written with the book. Absent means `auto`. */
  cover?: components['schemas']['ConfirmCoverChoice'];
}

export interface ConfirmBookResponse extends UploadResponse {
  coverImageUrl: string | null;
  bookId: string;
  author: string;
  series: string;
  seriesPosition: number | null;
  isStandalone: boolean;
  paths: { bookDir: string; manuscript: string; dotAudiobook: string };
}

/* ── Book state (re-hydration on open) ────────────────────────────────── */

export interface BookStateJson {
  bookId: string;
  manuscriptId: string;
  title: string;
  author: string;
  series: string;
  seriesPosition: number | null;
  isStandalone: boolean;
  manuscriptFile: string;
  castConfirmed: boolean;
  chapters: Array<{
    id: number;
    title: string;
    slug: string;
    duration?: string;
    excluded?: boolean;
    /** "Not queued" hold — the user removed this un-rendered chapter from the
        generation queue. Mirror of the server's BookStateJson type
        (`server/src/workspace/scan.ts`). Re-hydrated so the row keeps reading
        "Not queued" and the auto-work resume leaves it alone across a reload. */
    held?: boolean;
    /** TTS model key that produced this chapter's existing audio.
        Stamped at render time and lazy-backfilled from the segments
        file for legacy chapters. Mirror of the server's BookStateJson
        type (`server/src/workspace/scan.ts`). Drives the engine-drift
        badge per plan 35. */
    audioModelKey?: TtsModelKey;
    /** Distinct speaking characters per TTS engine they rendered in
        (per-character routing, plan 108). One key on a uniform chapter;
        the full breakdown on a mixed-engine chapter, which the Generation
        view shows as a "Kokoro (1), Qwen (6)" caption. Mirror of the
        server's BookStateJson type. */
    audioEngines?: Partial<Record<TtsEngine, number>>;
    /** ISO timestamp when the audio was synthesised; mirrors the
        segments file's `synthesizedAt`. */
    audioRenderedAt?: string;
    /** Durable record of the last synthesis FAILURE (mirror of the server's
        BookStateJson type). Only `'failed'` is persisted — "done" comes from
        `completedSlugs` (audio on disk) and "queued" is the absence of both.
        Lets a failed chapter re-hydrate as "Failed · reason" instead of the
        misleading "Queued" after a reload / queue-clear. */
    generationState?: 'failed';
    /** Human-readable reason behind `generationState: 'failed'`; surfaced on
        the chapter row's failed-state error box + Retry control. */
    generationError?: string;
    /** fs-19 — stable machine code for the failure class (drives the failed-row
        remediation rendering). Mirror of the server's BookStateJson type. */
    generationErrorCode?: string;
    /** fs-19 — concrete "what to do about it" copy for the failure. Mirror of
        the server's BookStateJson type. */
    generationRemediation?: string;
    /** srv-27 — advisory post-synthesis QA verdict for this chapter's audio.
        Mirror of the server's BookStateJson type; drives the "Suspect" badge. */
    audioQa?: ChapterQaVerdict;
  }>;
  coverGradient: [string, string];
  createdAt: string;
  updatedAt: string;
  /* Editable book-level audiobook metadata exposed in the Listen view's
     metadata editor. All optional so state.json files written before the
     Listen-meta wiring landed continue to load — the slice falls back to
     library/cast defaults when these are missing. */
  narratorCredit?: string | null;
  genre?: string | null;
  /** ISO 'YYYY-MM-DD' (no time component — pure calendar date). */
  publicationDate?: string | null;
  /** Long-form "about this audiobook" copy. Surfaced in the listen-view
      metadata editor and piped into the M4B `desc` / `ldes` atoms during
      Voice export (plan 33). */
  description?: string | null;
  /** Per-book editorial notes — source attribution, license, narration
      intent, in-progress thoughts. Workspace-internal (never exported).
      Plain text with markdown line breaks preserved verbatim. See plan 67. */
  notes?: string | null;
  /** Plan 73 — user-editable free-form tags. Optional on disk so books
      written before the field landed continue to load; the server scan
      pads with `[]` so the wire (`LibraryBook.tags`) always carries an
      array. */
  tags?: string[];
  /** fs-2 — BCP-47 book language ('en' default). Mirrors the server's
      BookStateJson; drives the Listen language badge + cast-view Qwen lock
      for non-English books. */
  language?: string;
  /** fs-65 Phase 3 — prosody annotation intent flag. Absent (undefined) ⇒ ON
      (eager default); only an explicit `false` opts out. The Task-13 trigger
      gate is `prosodyEnabled !== false`. */
  prosodyEnabled?: boolean;
  /** fs-65 Phase 3 — completion watermark; true once both prosody annotation
      passes (emotion + instruct) finish without chapter failures. Absent
      (undefined) or false ⇒ not yet annotated. Mirror of the server's
      BookStateJson type (`server/src/workspace/scan.ts`). */
  prosodyAnnotated?: boolean;
}

export interface BookStateResponse {
  state: BookStateJson;
  cast: { characters: Character[] } | null;
  /** Lightweight manuscript meta (wordCount, format) pulled from the
      in-memory ManuscriptRecord. Lets the Analysing screen show a size-aware
      ETA without loading the full sourceText. */
  manuscript: { wordCount: number; format: UploadResponse['format'] } | null;
  manuscriptEdits: { sentences?: Sentence[]; /** fs-58 — merge tombstone keys. */ mergedAwayKeys?: string[] } | null;
  /** Server-owned revisions cache state for this book (plan 286), or `null`
      when the book has never had revisions tracked. */
  revisions: RevisionsState | null;
  /** Set when revisions.json exists but could not be read; `revisions` is
      `null` in that case. The server's fixed, path-free sentence (OD2). */
  revisionsError?: string;
  /** Slugs of chapters whose live audio take (<slug>.mp3, .m4a or .ogg) exists on disk. A preserved earlier take (<slug>.previous.*) does not count. */
  completedSlugs: string[];
  /** Plan 289 — opaque per-field revision tokens of the four PUT /state
      slices, computed server-side from the raw files. Echoed back as
      `PutStateRequest.baseRevision`. Optional so an older server (or a
      hand-built fixture) reads as "no known base" and sends unconditionally. */
  sliceRevisions?: Record<StateSlice, SliceRevision>;
  /** Plan 77 — per-chapter EBU R128 loudness sidecar payloads keyed
      by chapter id. Read once at book-open so the LUFS report card on
      the Listen view doesn't have to fan out one chapter-audio meta
      fetch per row. Null entry = sidecar missing (legacy chapter /
      `AUDIO_LOUDNORM_ENABLED=false` / silent-source fallthrough). The
      map is empty `{}` when no audio has been generated yet. */
  chapterLufs?: Record<number, ChapterLoudness | null>;
  /** chapterId → analysed speaker ids. Derived from the analysis cache and
      used by hydrateFromBookState so each chapter row seeds only the
      characters that actually speak in that chapter; without this the
      reducer falls back to all-cast and the Generate view's pill list
      flickers from filtered to everyone on hydrate. */
  chapterCharacters?: Record<number, string[]>;
  /** #3440 — raw manuscript attribution id → canonical cast id, only for ids
      whose canonical form differs; same resolution `chapterCharacters` and
      cast `lines` use. Lets a client holding raw ids (SSE progress ticks,
      manuscript sentences, voice-prepare events) join them against the
      canonical chapter rows without re-implementing the resolver. Absent
      entries mean the raw id already equals its cast id or could not be
      resolved. */
  characterIdAliases?: Record<string, string>;
  /** #2254 — ids of chapters whose paragraph structure was merged at import
      (the degradation signal). Absent = not measured or nothing flagged. */
  paragraphsMergedChapters?: number[];
  /** fe-16 — characterId → engine the character ACTUALLY rendered in when it
      differs from its configured engine (`'kokoro'` when a Qwen character fell
      back across any rendered chapter). Threaded into `resolveVoiceStatus` so
      the cast Status pill reads "Fallback (Kokoro)". Empty / undefined when no
      audio has rendered or nothing fell back. */
  renderedFallbackByCharacter?: Record<string, string>;
  /** #2023, widened #2040 Wave 3 — orphaned characterId → resolution info.
      Keyed by a manuscript `characterId` that does NOT exactly match a live
      cast id (a cast/analysis id drift, e.g. a romanisation mismatch, or a
      since-superseded id), aggregated across any rendered chapter. Distinct
      from `renderedFallbackByCharacter` above, which is keyed by a REAL cast
      id whose configured ENGINE changed — this is a wrong-CHARACTER
      substitution, not an engine one. `characterId` (who actually rendered
      the line) is present only when the render stamped it; `resolution` /
      `resolvedCharacterId` / `segments` are always present. `rejectedAgainst`
      (#2092/#2089 D4) is every live cast id this orphaned id has been
      pair-rejected against, driving the banner's "Not <Name> · Undo" chip(s)
      — absent when never rejected. Empty / undefined when nothing is
      orphaned. */
  orphanedCharacterFallbacks?: Record<
    string,
    {
      characterId?: string;
      voiceName?: string;
      resolution: 'alias' | 'normalised' | 'unresolved';
      resolvedCharacterId?: string;
      segments: number;
      /** #2129 — whether this orphaned id's rendered AUDIO is still current, as
          opposed to whether the id resolves (`resolution`). `'unknown'` means the
          comparison could not be made and is presented as needing a re-render. */
      audioCurrent: 'true' | 'false' | 'unknown';
      rejectedAgainst?: string[];
    }
  >;
  /** #650 — render-time sentence→speaker map per rendered chapter
      (`{ [chapterId]: { [sentenceId]: characterId } }`), recovered from each
      chapter's `<slug>.segments.json`. The Generate view diffs it against the
      live manuscript to flag a `done` chapter whose sentences were reassigned
      after it rendered — precise (no reassign-then-undo false positive) and
      immediate. Absent for legacy/unrendered chapters; the view falls back to
      the time-based change-log heuristic when a chapter has no entry. */
  renderedSpeakersByChapter?: Record<number, Record<number, string>>;
  /** #1105 — render-time sentence→textHash map per rendered chapter
      (`{ [chapterId]: { [sentenceId]: djb2-base36 } }`), recovered from each
      chapter's `<slug>.segments.json`. The Generate view diffs it against the live
      manuscript text to flag a `done` chapter whose text was edited after it
      rendered (the text sibling of renderedSpeakersByChapter). Absent for
      pre-#1105/unrendered chapters; the view falls back to the time-based heuristic
      when a chapter has no entry. */
  renderedTextByChapter?: Record<number, Record<number, string>>;
  /** fs-58 — render-time sentence→instructHash map per chapter, populated only on
      the 1.7b liveInstruct path. Diffed against the live `instruct` to flag a chapter
      whose instruct was edited after it rendered. Absent for non-liveInstruct renders. */
  renderedInstructByChapter?: Record<number, Record<number, string>>;
  /** Editorial activity trail (regenerate confirms, etc.). Null when no
      change-log.json has been written yet — the layout falls back to an
      empty list so the Activity view doesn't replay a stale demo seed for
      a book that hasn't been touched. */
  changeLog: ChangeLogEvent[] | null;
  /** Persistent analysis state surfaced to the analysing view so it can
      render per-chapter Retry buttons after reload. failedChapterIds is
      the set of chapters whose Phase 0a cast detection threw across the
      analyzer's built-in retry — server-side they live in the analysis
      cache. #3435 — `stage1Ready` (the roster is final), `resumeRequired`
      (an unfinished book that has not reached Confirm needs a main resume) and
      `unattributedChapterIds` (non-excluded chapters with no current take)
      survive a reload and a dropped snapshot. */
  analysis?: {
    failedChapterIds: number[];
    failedChapterErrors?: Record<string, { code: string; message: string; remediation: string; phase: 'cast' | 'attribution' }>;
    stage1Ready?: boolean;
    resumeRequired?: boolean;
    unattributedChapterIds?: number[];
    /** #3507 — non-excluded chapters with no narratable text; they count as
        complete without audio. */
    noTextChapterIds?: number[];
  };
}

/** Drop-reason enum mirrored from server/src/store/dropped-quotes.ts.
    Two logical branches collapse out of verifyEvidenceAgainstSource:
    - `not_in_source`: normalised quote isn't a substring of the source
      (the "stitched fabrication" path)
    - `empty_after_normalisation`: pure whitespace / punctuation / empty
      after normaliseForMatch */
export type DropReason = 'not_in_source' | 'empty_after_normalisation';

export interface DroppedQuoteEntry {
  characterId: string;
  characterName: string;
  /** Capped at 2000 chars server-side — see `truncated`. */
  quote: string;
  truncated: boolean;
  reason: DropReason;
  /** Verbatim copy of the model's optional `note` field on the
      original evidence entry. */
  note?: string;
}

export interface DroppedQuotesBatch {
  recordedAt: string;
  route: 'analysis-stream' | 'analysis-chapters';
  totalDropped: number;
  affectedCharacters: number;
  entries: DroppedQuoteEntry[];
}

export interface DroppedQuotesResponse {
  manuscriptId: string;
  batches: DroppedQuotesBatch[];
}

/** Wire shape for `GET /api/library/active-analyses` — every book in the
    workspace whose `.audiobook/analysis-state.json` snapshot resolves to
    `paused` or `halted`, sorted by `writtenAt` DESC (freshest first).
    The library layout's cold-boot effect picks the first entry to seed
    the top-bar AnalysisPill so the pill appears immediately on a
    refresh — without the user having to navigate to a specific book's
    analysing route first. The full list is available so a follow-up
    can render per-card "Paused — resume?" badges.

    Disk `running` is coerced to wire `paused` server-side (no live
    in-flight job means the analyzer didn't survive the restart), so the
    `state` field never contains `'running'` over the wire from this
    endpoint. */
export type ActiveAnalysisSummary = components['schemas']['ActiveAnalysisSummary'];

export type ActiveAnalysesResponse =
  ApiPaths['/api/library/active-analyses']['get']['responses']['200']['content']['application/json'];

/* Cold-boot rehydration payload for the AnalysisPill across browser reload + server
   restart (`GET /api/books/:bookId/analysis/state`, generated from openapi.yaml, #3787).
   Either the live in-flight job's snapshot (`running`, may carry the live-only
   `subsetOrigin`) or the persisted .audiobook/analysis-state.json with a stored
   `running` coerced to `paused`. See docs/features/archive/32-sticky-analysis.md
   "Cold-boot rehydration". */
export type AnalysisStateResponse = components['schemas']['AnalysisState'];

export type StateSlice = 'cast' | 'manuscript' | 'state' | 'changeLog';

/** Plan 289 — field name -> opaque token. Clients echo it back unchanged. */
export type SliceRevision = components['schemas']['SliceRevision'];
export type MergeRevisions = components['schemas']['MergeRevisions'];

export interface PutStateRequest {
  slice: StateSlice;
  patch: unknown;
  /** Plan 289 — the revision this patch was built against. Absent = an
      unconditional write; a carried field the server has since changed is
      refused with 409 `stale_revision`. */
  baseRevision?: SliceRevision;
}

/** Plan 289 — PUT /state success body: the slice's tokens after the write. */
export interface PutStateResponse {
  revision: SliceRevision;
  /** #6259 — `cast` slice only: the voices of the rows as saved. */
  castVoices?: CastVoice[];
  /** Plan 317 — a `state` slice that confirms the cast: what happened to the linked characters. */
  followers?: import('./api-types').components['schemas']['VoiceFollowers'];
}

/* ── Library (on-disk workspace) ──────────────────────────────────────── */
/* These shapes mirror GET /api/library. Source of truth is openapi.yaml
   under components.schemas.LibraryResponse; until openapi:types regenerates
   api-types.ts they are also declared here for type-checking. */

export type LibraryBookStatus =
  | 'not_analysed'
  | 'analysing'
  | 'cast_pending'
  | 'voices_pending'
  | 'generating'
  | 'complete'
  | 'unreadable'
  | 'orphaned';

export interface LibraryBook {
  bookId: string;
  /** #7017 — true when `bookId` was made from the folder path because no
      state.json names it. A healthy book can then have the same id. */
  idFromFolder?: components['schemas']['LibraryBook']['idFromFolder'];
  /** #7017 — such a row's folder name, for the delete. */
  folder?: components['schemas']['LibraryBook']['folder'];
  title: string;
  author: string;
  series: string;
  seriesPosition: number | null;
  isStandalone: boolean;
  status: LibraryBookStatus;
  manuscriptId?: string;
  chapterCount: number;
  completedChapters: number;
  characterCount: number;
  voiceCount: number;
  /** Distinct voice ids (`voiceId ?? id`) behind `voiceCount`. The library
      view unions these across books for a library-wide DISTINCT-voices total
      — summing `voiceCount` would count a series-reused voice once per book.
      Optional only so pre-`voiceIds` fixtures/cached payloads still type;
      the server always emits it (defaults to `[]`). */
  voiceIds?: string[];
  matchedFromLibrary?: number;
  progress?: number;
  runtime?: string;
  lastWorkedOn: string;
  coverGradient: [string, string];
  /** Server-relative URL for the cached cover image when one is on
      disk. Undefined when no cover has been fetched/picked — the card
      and Listen header fall back to `coverGradient`. */
  coverImageUrl?: string;
  /** Where the cover came from; null when the book has none. */
  coverSource?: components['schemas']['LibraryBook']['coverSource'];
  /** Plan 40 — pan + zoom applied to coverImageUrl at render time.
      Absent → bare object-cover. */
  coverFraming?: components['schemas']['CoverFraming'];
  pinned?: boolean;
  /** Plan 73 — user-editable per-book tags. Always an array on the
      wire (server defaults to `[]` for books whose state.json predates
      the field), so the library view's tag-chip filter row can union
      across books without guarding on undefined. */
  tags: string[];
  /** fs-2 — BCP-47 book language. Present on the wire (server pads to 'en'),
      but typed optional so the ~20 test fixtures + mock factories that build a
      LibraryBook don't all need updating; consumers default to 'en'. */
  language?: string;
  /** Task 8 (#2246) — honest "is the language actually set?" signal. `language`
      above is the resolved display value (unset books still read 'en' for the
      badge), so it alone cannot tell a book that declared a language from one
      that never did; `languageSet` is that distinction — `true` when the book
      actually declared one, `false` when absent/null/empty. Optional for the
      same pre-existing-fixture reason as `language`; the server always emits
      it, consumers default it `?? false`. */
  languageSet?: boolean;
  /** fs-60 — which TTS engines are eligible for this book's language
      (independent of which engines are installed on this deployment — the
      frontend intersects this with its own installed-engines list). Optional
      like `language`, for the same pre-existing-fixture reason. */
  eligibleTtsEngines?: TtsEngine[];
}

export type CoverCandidate = components['schemas']['CoverCandidate'];

export interface SeriesMemorySummary {
  carriedCount: number; bespokeCount: number; designedCount: number;
  confirmedBookCount: number; // M for in-app surfaces (chip + reveal) — NOT series.books.length
  spanBooks: number;          // for exported artifacts (card + JSON)
  perBook: Array<{ bookId: string; index: number; principalCount: number; carriedPresent: number }>;
}
export interface CarriedCharacter {
  character: string; aliases: string[]; voiceId: string; voiceLabel: string;
  engine: string | null; voiceKind: 'designed' | 'cloned' | 'preset';
  firstBookId: string; lastBookId: string; bookIndices: number[]; carriedFullSpan: boolean;
  totalLines: number;
}
export interface SeriesMemoryDetail {
  series: { confirmedBookCount: number; spanBooks: number;
    books: Array<{ bookId: string; title: string; index: number; principalCount: number }> };
  carried: { count: number; bespokeCount: number; designedCount: number; characters: CarriedCharacter[] };
}

export interface LibrarySeries {
  name: string;
  books: LibraryBook[];
  seriesMemory?: SeriesMemorySummary | null;
}

export interface LibraryAuthor {
  name: string;
  series: LibrarySeries[];
}

export interface LibraryResponse {
  authors: LibraryAuthor[];
}

export type ChangeLogType =
  | 'regenerate'
  | 'voice_tune'
  | 'voice_reuse'
  | 'voice_lock'
  | 'boundary_move'
  | 'chapter_complete'
  | 'generation_run_complete'
  | 'chapter_failed'
  | 'generation_started'
  | 'cast_confirm'
  | 'name_change'
  | 'analysis_complete'
  | 'import'
  | 'library_add'
  | 'reparse'
  | 'scoring_started'
  | 'scoring_complete';

/* fs-15/fs-16 — listening stats + continue-listening shapes. Source of truth:
   openapi.yaml components.schemas.LibraryStats / ContinueListeningItem. */
export type LibraryStats = components['schemas']['LibraryStats'];
export type ContinueListeningItem = components['schemas']['ContinueListeningItem'];

export interface ChangeLogEvent {
  id: number;
  /** ISO timestamp for events produced at runtime. The view formats this into
      a relative `ts` + bucketed `date` at render time, so persisted entries
      age correctly across reloads. Optional only because the demo fixture
      pre-fills the display fields without a real clock. */
  at?: string;
  ts: string;
  date: 'today' | 'yesterday' | 'earlier';
  type: ChangeLogType;
  title: string;
  note: string;
  actor: 'you' | 'system';
  chapterId?: number;
  revertible?: boolean;
  /** Populated only by GET /api/workspace/changelog so the workspace view can
      show which book each event came from. Per-book change-log.json files on
      disk don't carry these fields — the aggregator attaches them at fetch
      time from the book's state.json. */
  bookId?: string;
  bookTitle?: string;
  author?: string;
}

export interface WorkspaceChangeLogCategoryCounts {
  voice: number;
  generation: number;
  manuscript: number;
  cast: number;
}

export interface WorkspaceChangeLogResponse {
  events: ChangeLogEvent[];
  /** ISO timestamp of the last event in this page when more follow; `null`
      when this page is the tail. Pass it back as `before` to fetch the next
      page. */
  nextCursor: string | null;
  /** Total events across the workspace — not just this page. Drives the
      "All (N)" pill in the Activity view so it stays truthful while the
      user scrolls. */
  totalCount: number;
  /** Per-category totals across the FULL workspace set. Drives the
      Voice/Generation/Manuscript/Cast pills so they don't lie when only
      part of the log is loaded. */
  categoryCounts: WorkspaceChangeLogCategoryCounts;
}

export interface ListenerApp {
  id: string;
  name: string;
  glyph: string;
  gradient: [string, string];
  platforms: string[];
  tagline: string;
  description: string;
  sendVerb: string;
}

export interface RegenReason {
  id: string;
  label: string;
  description: string;
  custom?: boolean;
}

export interface AnalysisPhase {
  id: number;
  label: string;
  detail: string;
  duration: number;
}

export interface ExportQueueItem {
  id: string;
  filename: string;
  format: 'm4b' | 'm4a' | 'mp3' | 'zip' | 'link' | 'srt' | 'vtt';
  size: string;
  status: 'done' | 'in_progress' | 'cancelling' | 'failed';
  timestamp: string;
  destination: string;
  progress?: number;
  url?: string;
  errorReason?: string;
  /** Non-fatal advisory to show alongside a `done` row — e.g. captions
      built from segments that predate render-time staleness tracking. */
  warning?: string;
  /* Plan 82 — re-fire context carried from the wire `BookExportJob`. The
     Retry button on a `failed` row reads these to re-POST the original
     export request via the exports-middleware `retryExport` thunk; the
     Download button on a `done` row reads `bookId` + `exportId` to build
     the `/api/books/{bookId}/exports/{exportId}/download` URL when `url`
     is absent. Optional only for the fixture-based mock fallback rows in
     `src/data/export-queue.ts` — every live `bookExportJobToQueueItem`
     row carries them. */
  bookId?: string;
  exportId?: string;
  wireFormat?: 'mp3-zip' | 'm4b' | 'mp3-folder' | 'aac-m4a-zip' | 'opus-ogg-zip' | 'captions';
  wireDestination?: 'download' | 'sync-folder';
  syncPath?: string;
  /* fs-52 final-review fix — only set (and only meaningful) when
     wireFormat === 'captions'. Carried so a failed captions job's Retry
     button can re-POST these required fields; without them the server's
     `POST /:bookId/exports` 400s (captionFileFormat/captionGranularity/
     captionScope are mandatory whenever format === 'captions'). */
  captionFileFormat?: 'srt' | 'vtt';
  captionGranularity?: 'line' | 'sentence' | 'word';
  captionScope?: 'whole-book' | 'per-chapter';
}

/* Audiobook export job + request schemas, sourced from the OpenAPI spec.
   The export modal polls `BookExportJob` until status === 'done' and
   then triggers a download via `downloadUrl`. */
export type BookExportRequest = components['schemas']['BookExportRequest'];
export type BookExportJob = components['schemas']['BookExportJob'];
export type ExportLanInfo = components['schemas']['ExportLanInfo'];
/* Plan 67 — shareable streaming-link payload returned by
   POST /api/books/{bookId}/share. The frontend opens a copy-to-clipboard
   modal with this URL. */
export type BookShareLink = components['schemas']['BookShareLink'];

/* fs-51 — per-book QA report returned by GET /api/books/{bookId}/qa-report.
   Aggregated live from existing per-chapter files; never persisted as its
   own book-level record. See `server/src/audio/qa-report.ts`. */
export type BookQaReport = components['schemas']['BookQaReport'];

/* ── Advanced config knob types ──────────────────────────────────────── */

/** One configurable knob as described by the server. */
export interface KnobDescriptor {
  key: string;
  group: string;
  label: string;
  help: string;
  /** 'device' is a string knob whose UI is a dropdown built from GET /api/gpu/devices
      (plus 'auto'/'cpu') instead of a free-text box. 'analyzer-engine' (#3084 P10) is a string
      knob whose UI is a dropdown of its static `options` plus the OpenAI-compatible endpoint
      models from GET /api/analyzer/models. */
  type: 'number' | 'integer' | 'boolean' | 'string' | 'enum' | 'device' | 'analyzer-engine';
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  /** When the knob takes effect: immediately, on sidecar restart, on server
      restart, or via a venv rebuild (the accelerator profile switch). */
  apply: 'live' | 'restart-sidecar' | 'restart-server' | 'rebuild';
  risk: 'low' | 'medium' | 'high';
  /** True when this knob is a prompt template (backed by /api/config/prompts/:key). */
  isPrompt: boolean;
  default: number | boolean | string;
}

/** A named group of knobs exposed by the server. */
export interface ConfigGroup {
  id: string;
  label: string;
  help: string;
  risk: 'low' | 'medium' | 'high';
  collapsedByDefault: boolean;
}

/** Reason `effective` is degraded/unresolved for a 'device' knob and the UI
    should flag it. 'cpu_fallback' = the requested device fell back to CPU;
    'uuid_unresolved' = a stored 'cuda-uuid:<uuid>' override matches no
    currently-visible card in the last-known device list. (A third,
    CUDA_VISIBLE_DEVICES env-shadow fact is global — not per-knob — and
    surfaces as a single Advanced Configuration banner instead, not here.) */
export type StaleReason = 'cpu_fallback' | 'uuid_unresolved';

/** Per-knob runtime value as returned by GET /api/config. */
export interface KnobValue {
  key: string;
  effective: number | boolean | string;
  /** Where the effective value came from. */
  source: 'default' | 'env' | 'override';
  /** True when the server has locked this knob (env-pinned, not user-editable). */
  locked: boolean;
  /** True when the user has an active override for this knob. */
  overridden: boolean;
  /** Set when `effective` is degraded/unresolved — see StaleReason. */
  staleReason?: StaleReason;
  /** Display labels for static options, on two knobs. On analyzer.fallback.target (#3084 P30) it
      also carries the Ollama model `local` resolves to and a note when the value comes from the
      legacy allowCloudFallback step; on analyzer.personaGeneration.engine (#6222) only the `auto`
      label. */
  analyzerEngine?: { localModel?: string; optionLabels: Record<string, string>; sourceNote?: string };
}

/** Map of key → KnobValue returned by the config endpoints. */
export type ConfigValues = Record<string, KnobValue>;

/** Full response from GET /api/config. */
export interface ConfigResponse {
  groups: ConfigGroup[];
  descriptors: KnobDescriptor[];
  values: ConfigValues;
  restartPending: boolean;
  /** Plan 2 §2.5 — true when CUDA_VISIBLE_DEVICES/CUDA_DEVICE_ORDER is set in
      the environment, silently overriding every per-engine device pin. */
  cudaEnvShadow: boolean;
  /** Keys of `server/.env` lines that look like leftover defaults from an
      older install. Non-empty prompts the Advanced Configuration cleanup
      notice; POST /api/config/env-cleanup comments them out (with a backup)
      and clears this list on the next fetch. */
  envCleanupCandidates: string[];
}

/** One CUDA card as enumerated by the sidecar (GET /api/gpu/devices). `resident`/
    `torchReservedMb` are merged in server-side from the sidecar's /health `gpus[]`
    (Task 13) — absent when /health was unreachable at proxy time. */
export interface GpuDevice {
  uuid: string;
  idx: number;
  name: string;
  total_mb: number;
  free_mb: number;
  resident?: Array<{ engine: string; actual_card: number | null; stale_reason?: string }>;
  torchReservedMb?: number;
}

/** Full response from GET /api/gpu/devices. `cpu` is always assumed available. */
export interface GpuDevicesResponse {
  devices: GpuDevice[];
  cpu: boolean;
}

/** Response from GET /api/ollama/device (Plan 2 §2.4) — the analyzer's live
    GPU/CPU/idle/unreachable placement, read-only (not app-pinnable; the
    analyzer connects to a user/OS-managed Ollama daemon). 'idle' means
    Ollama answered but nothing is currently resident (the common case
    between generations); 'unreachable' means the daemon didn't answer at
    all — the two used to collapse into one 'unknown' value (issue #1225). */
export interface AnalyzerDeviceResponse {
  device: 'cuda' | 'cpu' | 'idle' | 'unreachable';
}

/** Response from GET /api/ollama/gpu-split (#2367 Task 3) — mirrors the
    server's OllamaGpuSplitResult verbatim. Feeds the Advanced Configuration
    warning line for an avoidable multi-GPU split; the config-knob
    comparison (declared vs. detected) is Task 4's job, not this response's.

    Use `dataUnavailable` to distinguish "Ollama processes detected but VRAM
    unreadable" (driver limitation) from "genuinely no split found". */
export interface AnalyzerGpuSplitResponse {
  reachable: boolean;
  split: boolean;
  deviceIndices: number[];
  totalUsedMb: number;
  wouldFitSingleDevice: boolean;
  dataUnavailable: boolean;
}

/** Prompt state from GET/PUT /api/config/prompts/:id. */
export interface PromptState {
  id: string;
  text: string;
  isForked: boolean;
  defaultText: string;
}

/** A paired browser or companion device visible to the Admin panel. */
export interface PublicDevice {
  id: string;
  label: string;
  createdAt: string;
  expiresAt?: string;
  lastSeenAt?: string;
  revoked: boolean;
}

/** Result of POST /api/pair/session — the companion pairing QR payload + the
    fields the modal also shows for manual entry. */
export interface PairSessionInfo {
  qrPayload: string;
  hostPort: string;
  port: number;
  code: string;
  fpTag: string;
  expiresAt: number;
}

/* ── UI stage discriminated union ─────────────────────────────────────── */

export type View =
  | 'manuscript'
  | 'cast'
  | 'library'
  | 'generate'
  | 'listen'
  | 'log'
  | 'restructure';

export type Stage =
  | { kind: 'books' }
  | { kind: 'upload' }
  | { kind: 'analysing'; bookId?: string; manuscriptId?: string | null }
  | { kind: 'confirm'; bookId: string; openProfileId: string | null }
  | {
      kind: 'ready';
      bookId: string;
      view: View;
      /** #6488 — null when no chapter is named; the Manuscript then shows the first
       *  chapter that is not excluded. */
      currentChapterId: number | null;
      openProfileId: string | null;
    }
  | { kind: 'voices' }
  | { kind: 'changelog' }
  | { kind: 'account' }
  /* fs-18 — all-users Admin watch console (was the dev-only Worktrees
     dashboard, plan 86). Health board + generation throughput are visible to
     everyone; the git-worktree list inside the view stays gated behind
     `import.meta.env.DEV` (and its `/api/worktrees` server route 404s in prod). */
  | { kind: 'admin' }
  /* fs-23 — In-app Model Manager. Top-level view (like account/admin), reached
     from the Admin view. Consolidates all model install/inventory/residency
     controls that used to live in the Account view. */
  /* #3084 P34 — endpointId/endpointField open that endpoint's editor at the field; both are
     untrusted strings from the URL hash, and the view ignores an unknown one. */
  | { kind: 'model-manager'; endpointId?: string; endpointField?: string }
  /* fs-21 — first-run setup wizard, reached on the boot gate or from Account. */
  | { kind: 'setup' }
  /* Wave 3 — /about brand page, reached from the Admin view. */
  | { kind: 'about' }
  /* Advanced configuration — tune model, generation, and QA knobs. Reached
     from the Admin view and Account view. #3084 F7: `focusKey` is an
     untrusted knob key round-tripped from `#/advanced?focus=<key>`; the
     view validates it against the descriptors it actually renders and
     scrolls/highlights the matching row. `reasoningFocus` is the second,
     independent deep link (`#/advanced?reasoningEngine=&reasoningModel=`)
     to one model's reasoning-level row. */
  | { kind: 'advanced'; focusKey?: string; reasoningFocus?: { engine: 'gemini' | 'ollama'; model: string } }
  /* fe-37 — in-app multi-version release-notes history, reached from /about and
     Account → Application updates. */
  | { kind: 'release-notes' }
  /* fe-29 — offline Help / troubleshooting view. focusCode is an untrusted
     string round-tripped from the URL hash; the view validates it. */
  | { kind: 'help'; focusCode?: string }
  /* fs-16 — listening-stats dashboard. */
  | { kind: 'stats' };
