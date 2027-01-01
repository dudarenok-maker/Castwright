/* Walk the books/ tree (three levels: Author/Series/Book), merge each book's
   .audiobook/state.json with its on-disk audio/ contents, and return a shape
   matching the GET /api/library response. */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { sortDirNames } from './dir-order.js';
import { EXT_TO_FORMAT } from '../parsers/extensions.js';
import { join } from 'node:path';
import {
  BOOKS_ROOT,
  audioDir,
  bookDirByDisplay,
  castJsonPath,
  castReuseCarryoverJsonPath,
  changeLogJsonPath,
  coverImagePath,
  dotAudiobook,
  ensureWorkspace,
  makeBookId,
  stateJsonPath,
} from './paths.js';
import { coverImageUrlFor, type CoverImageSource } from '../cover/cover-url.js';
import { honouredEmptiedChapterIds } from './emptied-chapters-io.js';
import { borrowsVoiceLink, voiceLinkId, type BorrowableRow } from './borrowed-voice-link.js';
import { readJson } from './state-io.js';
import { readStateJsonWithRecovery, updateStateJsonLocked } from './state-migrate.js';
import { recheckWait } from './rename-optional.js';
import { BookLookupHeldError } from './book-state-unreadable.js';
import { ensureChapterUuids } from './chapter-uuid.js';
import { withBookLock } from './book-lock.js';
import { hasCastRows, voicesAreWaiting } from './voices-waiting.js';
import { canonicalDirKey, isUnaddressedDir } from './book-dir-key.js';
import {
  analysisCompleteFor,
  hasCurrentTake,
  loadAnalysisCache,
  noTextChapterIds,
  reachedConfirm,
} from '../store/analysis-cache.js';
import { normaliseBookLanguage, resolveEligibleEngines } from '../tts/language.js';
import { ALL_TTS_ENGINES, type TtsEngine } from '../tts/model-keys.js';
import {
  deriveSeriesMemory,
  summarize,
  type SeriesBookInput,
  type SeriesCharacterInput,
  type SeriesMemorySummary,
} from './series-memory.js';
import { voiceKindFor } from './voice-kind.js';
import {
  chapterAudioExists,
  deriveTakeFields,
  healTakeFields,
  journalNamedSlugs,
  livePartPath,
  TAKE_STATE_FIELDS,
  type TakeFields,
} from './take-fields.js';
import { describeVoice } from '../tts/voice-mapping.js';
import { deterministicGradient } from '../cover/gradient.js';

export type LibraryBookStatus =
  | 'not_analysed'
  | 'analysing'
  | 'cast_pending'
  | 'voices_pending'
  | 'generating'
  | 'complete'
  | 'unreadable'
  | 'orphaned';

export interface BookStateJson {
  /** Schema version of the on-disk shape. Stamped on every write by
      `stampStateSchema` in `server/src/workspace/state-migrate.ts`.
      Absent in legacy files written before the seam landed — those are
      interpreted as v1 by `migrateStateJson`. See plan 27 for the
      rename-vs-add policy. */
  schema?: number;
  bookId: string;
  manuscriptId: string;
  title: string;
  author: string;
  series: string;
  seriesPosition: number | null;
  isStandalone: boolean;
  manuscriptFile: string; // e.g. 'manuscript.epub'
  castConfirmed: boolean;
  /** The `jid` of the last relabel (restructure) whose chapter map landed,
      stamped in the same write (R6-5). Never cleared; every writer that spreads
      the state it read keeps it. */
  relabelJid?: string;
  /** #7007: voices wait in cast-reuse-carryover.json (a re-parse left them there and no
      analysis has written cast.json from them yet), so they are known of while that file is
      hidden. Absent means no. Server-only; `PUT /state` keeps what is on disk. */
  voicesWaiting?: true;
  chapters: Array<{
    id: number;
    title: string;
    slug: string;
    /** srv-35 (plan 190) — immutable per-chapter identifier, stable across
        restructure (merge/split/reorder) and rename, unlike the positional
        `id` and the `id`-embedding `slug`. Minted lazily by
        `ensureChapterUuids` (server/src/workspace/chapter-uuid.ts) at the
        read seams that already persist (scan, book-state GET, restructure),
        so legacy books gain a uuid on first touch — no schema bump (plan 27
        add policy). The sync manifest (srv-32) and resume bookmarks key by
        this. Optional so legacy state.json files load cleanly. */
    uuid?: string;
    duration?: string;
    excluded?: boolean;
    /** "Not queued" hold — the user explicitly removed this (un-rendered)
        chapter from the generation queue (queue-modal delete of its
        chapter-scope entry). Distinct from `excluded`: a held chapter stays
        PART of the book (no audio cleanup, still counts toward the book being
        "not fully generated"), it's just not on the work queue and the
        auto-work resume must NOT re-enqueue it. Cleared when the user clicks
        "Generate this chapter". Persisted so the choice survives reload —
        without it, `chapter.state` re-hydrates to "queued" and the row lies.
        Optional so legacy state.json files load cleanly. */
    held?: boolean;
    /** TTS model key that produced this chapter's audio file. Stamped on
        successful render (server/src/routes/generation.ts post-render
        block) and backfilled lazily from audio/<slug>.segments.json on
        scan for chapters that pre-date this field. Used by the frontend
        to surface "engine drift" — chapters generated with a different
        engine than the project's current `ui.ttsModelKey`. Optional so
        unrendered chapters and very old state.json files load cleanly. */
    audioModelKey?: string;
    /** Distinct speaking characters per TTS engine they ACTUALLY rendered in
        (per-character routing, plan 108). Stamped on render and backfilled
        from segments `characterSnapshots` on scan. Drives the mixed-engine
        "Kokoro (1), Qwen (6)" caption; for a uniform chapter it has one key
        matching `audioModelKey`'s engine. Optional for legacy/unrendered. */
    audioEngines?: Record<string, number>;
    /** ISO timestamp when the audio was rendered. Mirrors segments file's
        `synthesizedAt`. Used as a tie-breaker for cast-drift detection
        (was the cast confirmed before or after the audio was made?). */
    audioRenderedAt?: string;
    /** Take identity of the live take (spec §4.1). Written by `prepareTake` and `ensureTakeIdentity`. */
    audioTakeId?: string;
    /** Sticky flag set by `renameChapter` (and by merge/split when an
        explicit title override is supplied). Locks the title against
        both heuristic refresh paths: the opportunistic
        `refreshChapterTitles` on book-state GET and the explicit POST
        `/api/books/:bookId/chapters/refresh-titles`. Absent or false
        on parser-derived titles so heuristic improvements can still
        land. Round-trips through `state.json` and through the portable
        book bundle (plan 75). */
    titleOverridden?: boolean;
    /** `true` ONLY when the app itself made the title up (the fallback
        "Chapter N" for a chapter with no heading). Absent means the title
        came from the manuscript or the user - including every legacy chapter
        written before this field existed, which is therefore never
        renumbered. Never persisted as `false`. Server-only (not in
        `openapi.yaml`); carried across `PUT /state` by chapter id like
        `uuid`. */
    titleSynthesized?: boolean;
    /** Durable record of the LAST synthesis FAILURE for this chapter.
        Only `'failed'` is ever persisted — "done" is derived from the
        audio file on disk (`completedSlugs`) and "queued" is the absence
        of both, so a full status enum would just duplicate disk truth.
        Written by the generation route's failure path and CLEARED on a
        successful render, so a chapter that failed (no audio on disk)
        re-hydrates as "Failed · reason" instead of the misleading
        "Queued" after a reload or queue-clear. Distinct from
        `analysis.failedChapterIds` (Phase 0/1 analysis failures).
        Optional so legacy state.json files load cleanly. */
    generationState?: 'failed';
    /** Human-readable reason for the persisted `generationState: 'failed'`.
        Mirrors the `chapter_failed` SSE broadcast's `errorReason`. */
    generationError?: string;
    /** fs-19 — stable machine code for the failure class (drives the
        frontend's remediation rendering). Mirrors the `chapter_failed`
        broadcast's `errorCode`. Cleared on a successful render. */
    generationErrorCode?: string;
    /** fs-19 — concrete "what to do about it" copy for the failure.
        Mirrors the `chapter_failed` broadcast's `remediation`. Cleared on
        a successful render. */
    generationRemediation?: string;
    /** srv-27 — advisory post-synthesis QA verdict for this chapter's audio.
        Stamped on a successful render; drives the "Suspect" badge in the
        Generate + Listen views. Optional so legacy state.json files load
        cleanly. ADVISORY only — never gates completion. */
    audioQa?: {
      status: 'ok' | 'suspect';
      reasons: string[];
      measuredLufs: number | null;
      truePeakDb: number | null;
      durationSec: number;
      expectedSec: number | null;
      checkedAt: string;
    };
  }>;
  coverGradient: [string, string];
  /** Cached cover-image metadata. Bytes live next to state.json at
      .audiobook/cover.jpg (see `coverImagePath` in workspace/paths.ts).
      Populated by the multi-source cover fetch (server/src/cover/store.ts)
      OR by a local upload (server/src/cover/upload.ts) and reverted by
      DELETE /api/books/:bookId/cover. Optional so books imported before
      this feature continue to load and fall back to the procedural
      gradient on the card.

      Plan 36 shipped `openLibraryId`/`originalUrl`/`fetchedAt`; plan 40
      added `source` (discriminator), `originalFilename` + `uploadedAt`
      (local uploads only), and `framing` (render-time pan + zoom). All
      added fields are optional; legacy records without `source` infer
      `source: 'openlibrary'` by the presence of `openLibraryId`. */
  coverImage?: {
    /** Discriminator. Legacy records (pre-multi-source) may carry
        `openLibraryId` instead of `candidateId`. At read time `source` picks
        what the UI offers (no Remove for a designed cover); `openLibraryId` is
        unused. */
    source?: CoverImageSource;
    /** Epoch ms of the last write of the cover bytes; the `?v=` of the cover
        URL. Absent on legacy records (see `coverVersion`). */
    version?: number;
    /** Composite `<source>:<localId>` written by the multi-source fetch. */
    candidateId?: string;
    /** Legacy (plan 36) — OpenLibrary-only id. Read-tolerated, not written. */
    openLibraryId?: string;
    originalUrl?: string;
    fetchedAt?: string;
    originalFilename?: string | null;
    uploadedAt?: string;
    framing?: {
      offsetX: number;
      offsetY: number;
      zoom: number;
    };
  };
  createdAt: string;
  updatedAt: string;
  /** Chapter-title parser version that produced the current titles.
      When less than `CHAPTER_TITLE_PARSER_VERSION` (or absent), the
      book-state GET handler runs a non-destructive title refresh
      against the saved source file and bumps this field. Slug, audio,
      analysis state, etc. are all preserved across the refresh. See
      `server/src/parsers/version.ts`. */
  chapterTitleParserVersion?: number;
  /** The extractor version (`parsers/version.ts`) that produced this book's
      chapter text. Absent means 1. Written when the book is created
      (`POST /api/books`) and when the user explicitly re-parses or replaces the
      manuscript (`applyReparse`); every other write carries it. Implicit
      re-reads (hydrate, title refresh) use it so persisted offsets stay valid
      (#4217). */
  manuscriptExtractorVersion?: number;
  /* Editable audiobook metadata surfaced by the Listen view's metadata editor.
     Optional so older state.json files keep loading; absent fields fall back
     to library/cast defaults on the frontend. */
  narratorCredit?: string | null;
  genre?: string | null;
  publicationDate?: string | null;
  /* Long-form "about this audiobook" copy, surfaced in the M4B `desc` /
     `ldes` atoms during Voice export (plan 33). Free-form text (markdown
     line breaks are preserved in the editor; M4B atoms carry plain text). */
  description?: string | null;
  /* Per-book editorial notes — source attribution, license, narration
     intent, in-progress thoughts. Workspace-internal (never exported).
     Plain text with markdown line breaks preserved verbatim. Plan 67. */
  notes?: string | null;
  /* Per-book chapter audio output format. Stamped on every state.json
     write; absent on books written before plan 72 — those are interpreted
     as `'mp3'` by callers (the read path defaults at the seam, see
     `bookStateAudioFormat` below). Values: `'mp3'` (libmp3lame VBR V2,
     default), `'aac-m4a'` (AAC-LC ≈ 128 kbps in an M4A container) or
     `'opus'` (libopus ≈ 96 kbps VBR in an Ogg container). Drives the
     extension used by `generation.ts` and the codec dispatch in
     `server/src/tts/mp3.ts:encodePcmToAudio`. */
  audioFormat?: 'mp3' | 'aac-m4a' | 'opus';
  /* User-editable free-form tag strings. Powers the library view's
     tag-chip filter row (plan 73). Optional on disk so books written
     before the field landed continue to load — `scanBook` defaults to
     `[]` so the wire shape always carries the array. Edits round-trip
     through PUT /api/books/:bookId/state with `slice: 'state'`. */
  tags?: string[];
  /* BCP-47 manuscript language (fs-2). Default `'en'`. Drives same-language
     narration: a non-`'en'` book forces every character — INCLUDING the
     narrator — onto a designed Qwen voice and BLOCKS the Kokoro
     cross-language fallback (Kokoro is English-only). Optional on disk so
     books written before fs-2 keep loading; the read path defaults at the
     seam (`bookStateLanguage` below) so callers never read `state.language`
     directly. Additive optional field — `CURRENT_STATE_SCHEMA` does NOT bump
     (plan 27 rename-vs-add policy). Set at confirm time by
     `server/src/routes/import.ts`. */
  language?: string | null;
  /* fs-65 Phase 3 — prosody annotation intent flag. Absent (undefined) ⇒ ON
     (eager default); only an explicit `false` opts out. The Task-13 client
     trigger gate is `prosodyEnabled !== false`. Renamed from `liveInstruct`
     (fs-57); legacy books without the field are treated as opted-in.
     Additive optional field — `CURRENT_STATE_SCHEMA` does NOT bump
     (plan 27 rename-vs-add policy). */
  prosodyEnabled?: boolean;
  /* fs-65 Phase 3 — completion watermark set once BOTH prosody annotation
     passes (emotion + instruct) finish without any chapter failures.
     Absent (undefined) or false ⇒ not yet annotated; the auto-trigger
     re-runs when absent. Distinct from `prosodyEnabled` (Task 11 intent
     flag): `prosodyEnabled` = "should we annotate", `prosodyAnnotated`
     = "annotation finished".
     Additive optional field — `CURRENT_STATE_SCHEMA` does NOT bump
     (plan 27 rename-vs-add policy). */
  prosodyAnnotated?: boolean;
  /* Plan 289 (#3784) — server-owned salt for the per-field slice revision
     tokens (`workspace/slice-revision.ts`). Minted by both import paths,
     rotated by re-parse, replace-manuscript and Start fresh, written by
     nothing else; never on the PUT /state whitelist. Absent on a legacy book
     (salts as ''), and no reader may require it. Additive optional field —
     `CURRENT_STATE_SCHEMA` does NOT bump (plan 27 rename-vs-add policy). */
  editEpoch?: string;
  /* Plan 290 (#3837) — stale-evidence marker: the saved sentences in
     manuscript-edits.json are keyed to a chapter structure older than
     `chapters`. Set by `applyReparse` (re-parse / replace-manuscript) when
     saved sentences survive it, and by the bundle overwrite and the backup
     restore, which leave the local edits file beside a swapped-in chapter
     list: those two stamp it only when the edits hold sentences (or cannot
     be read) AND the chapter list differs from the current one, the
     extractor stamp differs (#4217), or the book is already marked
     (`swapLeavesStaleEvidence`); cleared only by the
     main analysis persist. Never written as `false` (true or absent); never
     on the PUT /state whitelist. Additive optional field —
     `CURRENT_STATE_SCHEMA` does NOT bump (plan 27 rename-vs-add policy). */
  sentencesPredateChapters?: true;
  /* srv-59 Task 11 — provenance of the analyzer run that produced the
     current cast/sentences. Written at BOTH analysis-completion persist
     sites in server/src/routes/analysis.ts (the main whole-book route and
     the chapter-subset retry route); the subset route REWRITES this block
     wholesale (fresh `at` + recomputed `report`), since a subset run
     supersedes whatever provenance the last full run left behind.
     `report` is present only when the dialogue-structure engine (srv-59)
     actually ran for at least one chapter this pass (aggregated via
     `aggregateStructureReports` in analysis.ts) — omitted when the engine
     was off (or every chapter served from cache) for the whole run. #2275
     C3: this used to also be true of `maxMergedTurnsInParagraph` (folded
     into `report` by the now-deleted `mergeMaxMergedTurns`, fabricating a
     zeroed `report` when the engine never ran), which is why that field now
     lives as a SIBLING of `report` below instead — see its own doc comment.
     Additive optional field — `CURRENT_STATE_SCHEMA` does NOT bump (plan 27
     rename-vs-add policy); absent on state.json files written before this
     landed, and no reader may require it. */
  analysisProvenance?: {
    engine: string;
    model: string;
    at: string;
    structureEngineVersion: 1;
    report?: AnalysisProvenanceReport;
    /* srv-59 Task 11 (review follow-up) — which kind of run produced this
       block: `'book'` from the main whole-book route, `'subset'` from a
       chapter-retry ("Re-analyse") pass that only reprocessed some
       chapters. Without this, a subset run's report is indistinguishable
       from a whole-book one even though it covers far fewer chapters.
       Optional + additive: absent on state.json files written before this
       landed, and no reader may require it. */
    scope?: 'book' | 'subset';
    /** Count of chapters this pass actually reprocessed — 'book': every
        chapter; 'subset': just the retried ones. Optional/additive, same as
        `scope`. */
    chaptersCovered?: number;
    /** #2267 — worst-paragraph merged dialogue-turn count across the book
        (max, not sum). A manuscript property, not an engine report: it needs
        only chapter text + the book's resolved language, never a dialogue-
        structure `EngineReport`, so it lives as a sibling of `report` rather
        than inside it (#2275 C3) — it must keep having a reading on a run
        where `report` is entirely absent (engine off, or every chapter this
        pass served from cache; design of record §4). ABSENT means not
        measured: either an older analysis, or a language with no
        paragraph-dash convention. Never default it to 0 — 0 means "measured
        clean", absent means "not measured". */
    maxMergedTurnsInParagraph?: number;
    /** #6266 — the phases that switched to the fallback analyzer in this run
        (0 = cast, 1 = sentences), at most one entry per phase, with the target
        and the reason. The list covers only the run that finished: a resumed run
        does not carry an earlier run's switch, even for chapters it reuses.
        Optional/additive: absent means neither phase switched (a switch in the
        front-matter check alone is only logged), or the file is older than the
        field; no reader may require it. */
    fallbacks?: Array<{ phase: 0 | 1; engine: string; model: string; reason: string }>;
  };
}

/** Aggregated dialogue-structure engine (srv-59) counters for a completed
    analysis run — the `report` slice of `BookStateJson.analysisProvenance`.
    A subset of `EngineReport` (server/src/analyzer/dialogue-structure/types.ts):
    drops the per-chapter-only `language`/`lumped`/`flagOnly` fields that
    don't make sense once summed across a whole book. */
export interface AnalysisProvenanceReport {
  /* Omitted (not 0) when every aggregated chapter had zero classified
     sentences (totalWeight === 0) — a real "0% aligned" run and "nothing
     was classified" are different facts; a 0 here would misrepresent the
     latter as the former. See aggregateStructureReports in analysis.ts. */
  alignedPct?: number;
  confirmed: number;
  corrected: number;
  flagged: number;
  /* #2253 — "no verdict" sentences, split out of `flagged`. Additive OPTIONAL
     field: `CURRENT_STATE_SCHEMA` does NOT bump (see the rename-vs-add policy
     above), state.json files written before this landed simply lack the key,
     and no reader may require it. Always written by
     `aggregateStructureReports` going forward. */
  unresolved?: number;
  escalated: number;
  escalationAccepted: number;
}

/** Resolved chapter audio format for a book — `audioFormat` from
 *  state.json when present, else `'mp3'` (backward compat for state files
 *  written before plan 72). Use everywhere the value drives generation or
 *  on-disk lookup; never read `state.audioFormat` directly so the default
 *  stays in one place. */
export function bookStateAudioFormat(state: BookStateJson): 'mp3' | 'aac-m4a' | 'opus' {
  return state.audioFormat ?? 'mp3';
}

/** Resolved BCP-47 language for a book — `language` from state.json when
 *  present, else `'en'` (backward compat for state files written before
 *  fs-2). Use everywhere the value drives narration routing or the analyzer
 *  preamble; never read `state.language` directly so the default and
 *  normalisation stay in one place. */
export function bookStateLanguage(state: BookStateJson): string {
  return normaliseBookLanguage(state.language);
}

/** True when `state` carries no usable language — the field is absent,
 *  `null` ("stated absence"), empty, or whitespace-only. Absence is a fact,
 *  not English: a stored `null` (set on a surrendered detection) means unset
 *  just like a missing key, so the honest readers treat both identically. */
function bookLanguageIsUnset(state: BookStateJson): boolean {
  const raw = state.language;
  return raw === undefined || raw === null || raw.trim() === '';
}

/** Client-facing error thrown when a book's language is unset — absent key,
 *  `null`, empty, or whitespace-only. Distinct from `bookStateLanguage`'s
 *  `'en'` default: an unset field is a fact about the book, not English, and
 *  the paths that change behaviour on absence (Task 6) must not be told a
 *  confident lie. The message is deliberately client-facing — this text can
 *  reach a user over the LAN HTTPS UI — so it points at where they fix it
 *  ("Book settings") and never at a filesystem path. */
export class BookLanguageUnsetError extends Error {
  constructor() {
    super(
      'No language is set for this book. Open Book settings and choose a language before proceeding.',
    );
    this.name = 'BookLanguageUnsetError';
  }
}

/** Honest language reader — `state.language` when the book actually has one,
 *  else `null`. Never defaults. Absent key, `null`, empty and whitespace-only
 *  all mean unset. The paths that change behaviour on absence use this; the
 *  display paths keep `bookStateLanguage` (which must never see `undefined`). */
export function bookStateLanguageOrNull(state: BookStateJson): string | null {
  return bookLanguageIsUnset(state) ? null : state.language!;
}

/** Honest strict reader — returns a book's language or throws
 *  `BookLanguageUnsetError`. Use where absence must fail loudly rather than
 *  silently read as English. */
export function requireBookStateLanguage(state: BookStateJson): string {
  if (bookLanguageIsUnset(state)) {
    throw new BookLanguageUnsetError();
  }
  return state.language!;
}

export interface LibraryBook {
  bookId: string;
  /** #7017 — true when no state.json names this book's id, so `bookId` is made
      from the folder path. A healthy book that was renamed can have the same id;
      `DELETE /api/books/:bookId` asks which of the two is meant. */
  idFromFolder: boolean;
  /** #7017 — `idFromFolder` rows only: `Author/Series/Title` as the folders are named
      on disk (`title` can come from the file). Two such rows can have one id; the
      delete sends this back, and it is only ever compared with the same walk. */
  folder?: string;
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
  /** The distinct voice ids (`voiceId ?? id`) behind `voiceCount`. Exposed
      so the library view can union them across books for a library-wide
      DISTINCT-voices total — summing `voiceCount` would count a voice
      reused across a series once per book. Always present (defaults to
      `[]` when cast.json is absent or malformed). */
  voiceIds: string[];
  matchedFromLibrary?: number;
  progress?: number;
  runtime?: string;
  lastWorkedOn: string;
  coverGradient: [string, string];
  /** Server-relative URL to the cached cover image when one is on disk
      (`<bookDir>/.audiobook/cover.jpg`). Undefined when no cover has
      been fetched / picked — the card / Listen header fall back to the
      procedural gradient. */
  coverImageUrl?: string;
  /** Where the cover on disk came from; null when there is no cover (or a
      legacy record does not say). */
  coverSource: CoverImageSource | null;
  /** Plan 40 — optional pan + zoom applied at render time. Absent →
      bare `object-cover` (pre-plan-40 behaviour). Only meaningful
      when `coverImageUrl` is present too. */
  coverFraming?: { offsetX: number; offsetY: number; zoom: number };
  pinned?: boolean;
  /** Plan 73 — user-editable tags. Always an array on the wire
      (defaults to `[]` for books whose state.json predates the
      field) so the chip-filter row in the library view doesn't need
      to handle the undefined case. */
  tags: string[];
  /** fs-2 — BCP-47 book language. Always present on the wire (defaults to
      `'en'` for books whose state.json predates the field) so the library
      card's language badge + filter pill have a non-optional source. */
  language: string;
  /** Task 8 (#2246) — the honest "is the language actually set?" signal.
      `language` above is the resolved display value (an unset book is still
      surfaced as 'en' so the card badge / filter pill never see undefined);
      `languageSet` is what tells a consumer a book really declared English
      from one that never declared anything. False when state.json carries no
      usable language (absent key, `null`, empty or whitespace-only) or there
      is no state.json at all. */
  languageSet: boolean;
  /** fs-60 — which TTS engines are eligible for this book's language,
      independent of install state (frontend intersects with its own
      installed-engines list). Computed via resolveEligibleEngines against
      the full engine set — not a live install probe. */
  eligibleTtsEngines: TtsEngine[];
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

const MANUSCRIPT_EXTS = Object.keys(EXT_TO_FORMAT).map((ext) => `.${ext}`);

/* Cast.json shape — only the fields scanBook reads. Kept minimal here; the
   authoritative shape lives in server/src/tts/synthesise-chapter.ts. */
interface CastJsonForScan {
  characters?: BorrowableRow[];
}

/* Segments file shape — durationSec for runtime totals; the take fields the heal derives (modelKey +
   synthesizedAt, snapshots, qa) for lazy backfill of state.json's audioModelKey /
   audioRenderedAt fields on legacy chapters that pre-date those fields
   landing in state.json (see backfillAudioModelKeys below). */
interface SegmentsJsonForScan {
  durationSec?: number;
  modelKey?: string;
  synthesizedAt?: string;
  takeId?: string;
  /** The advisory QA verdict; fills `audioQa` when absent (§4.3). */
  qa?: TakeFields['audioQa'];
  /** Per-character render snapshots — source for the `audioEngines` breakdown
      backfill on chapters that pre-date that field (false-drift fix). */
  characterSnapshots?: Record<string, { voiceEngine?: string; renderedFallbackEngine?: string }>;
}

function formatRuntime(totalSec: number): string {
  const totalMin = Math.round(totalSec / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function listDirs(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    return sortDirNames(
      readdirSync(path, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name),
    );
  } catch {
    return [];
  }
}

function listFiles(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/* ── Series-memory helpers ───────────────────────────────────────────────────
   buildInputsFromBooks: converts ALREADY-SCANNED LibraryBook[] → SeriesBookInput[],
   reading each confirmed book's cast.json once (scanBook discards cast characters,
   so this one extra read per book is required). Used by scanLibrary to avoid
   re-scanning the whole tree a second time.                                        */

const PRINCIPAL_LINE_FLOOR = 5;

/** A confirmed cast means `voices_pending`, `generating`, or `complete`
    (LibraryBook has no `castConfirmed` field — only `status` — so this is the
    correct mapping). */
const isConfirmed = (b: LibraryBook) =>
  b.status === 'voices_pending' || b.status === 'generating' || b.status === 'complete';

interface CastCharForMemory {
  id: string;
  name?: string;
  aliases?: string[];
  voiceId?: string;
  ttsEngine?: string | null;
  overrideTtsVoices?: Record<string, { name: string }> | null;
  lines?: unknown[] | number;
  matchedFrom?: { bookId?: string; characterId?: string } | null;
}

/** isTtsEngine: narrows a string | null to TtsEngine so we can call describeVoice and
    voiceKindFor without unsafe casts. Add new engines here when they land. */
function isTtsEngine(
  e: string | null | undefined,
): e is 'coqui' | 'piper' | 'kokoro' | 'gemini' | 'qwen' {
  return e === 'coqui' || e === 'piper' || e === 'kokoro' || e === 'gemini' || e === 'qwen';
}

async function readCastForMemory(
  author: string,
  series: string,
  title: string,
): Promise<CastCharForMemory[]> {
  try {
    const json = await readJson<{ characters?: CastCharForMemory[] }>(
      castJsonPath(bookDirByDisplay(author, series, title)),
    );
    return json?.characters ?? [];
  } catch {
    return [];
  }
}

/** Map ALREADY-SCANNED books → confirmed-only, library-indexed SeriesBookInput[].
    Reads each confirmed book's cast.json once; does NOT re-scan the book tree. */
export async function buildInputsFromBooks(books: LibraryBook[]): Promise<SeriesBookInput[]> {
  const confirmed = books
    .filter(isConfirmed)
    .sort((a, b) => (a.seriesPosition ?? 0) - (b.seriesPosition ?? 0) || a.title.localeCompare(b.title));
  const inputs: SeriesBookInput[] = [];
  for (let i = 0; i < confirmed.length; i++) {
    const b = confirmed[i];
    const cast = await readCastForMemory(b.author, b.series, b.title);
    inputs.push({
      bookId: b.bookId,
      index: i + 1,
      title: b.title,
      characters: cast.map((ch): SeriesCharacterInput => {
        const engine = ch.ttsEngine ?? null;
        const voiceName = isTtsEngine(engine) ? (ch.overrideTtsVoices?.[engine]?.name ?? '') : '';
        const lineCount = Array.isArray(ch.lines)
          ? ch.lines.length
          : typeof ch.lines === 'number'
            ? ch.lines
            : 0;
        return {
          characterId: ch.id,
          name: ch.name ?? ch.id,
          aliases: ch.aliases ?? [],
          voiceId: borrowsVoiceLink(ch, cast) ? null : (ch.voiceId ?? null),
          // Per-engine voice file — the SECOND voice-identity facet. Stable in the
          // debut book where `voiceId` (the reuse key) is still null. Empty → null.
          voiceName: voiceName || null,
          voiceLabel: isTtsEngine(engine) ? describeVoice(engine, voiceName) : '',
          engine,
          voiceKind: voiceKindFor(isTtsEngine(engine) ? engine : null),
          isPrincipal: lineCount >= PRINCIPAL_LINE_FLOOR,
          matchedFrom: ch.matchedFrom ?? null,
          lineCount,
        };
      }),
    });
  }
  return inputs;
}

/** Walk the title directories under `<BOOKS_ROOT>/<author>/<series>/` and
 *  scanBook each one, filtering nulls. Used by the series-memory route so
 *  it can enumerate a specific series without re-scanning the whole library. */
export async function scanSeriesBooks(author: string, series: string): Promise<LibraryBook[]> {
  ensureWorkspace();
  const titles = listDirs(join(BOOKS_ROOT, author, series));
  const rows = await scanBooks(titles.map((title) => [author, series, title]));
  return rows.filter((b) => b !== null);
}

/** Full pipeline: enumerate + scan the series, then build SeriesBookInput[]
 *  from the resulting LibraryBook array. */
export async function buildSeriesInputs(author: string, series: string): Promise<SeriesBookInput[]> {
  const books = await scanSeriesBooks(author, series);
  return buildInputsFromBooks(books);
}

/* ── end series-memory helpers ───────────────────────────────────────────── */

export function findManuscriptFile(bookDir: string): string | null {
  const files = listFiles(bookDir);
  for (const f of files) {
    const lower = f.toLowerCase();
    if (lower.startsWith('manuscript.') && MANUSCRIPT_EXTS.some((ext) => lower.endsWith(ext))) {
      return f;
    }
  }
  return null;
}

function relativeTimeFromMs(then: number): string {
  const diffMs = Date.now() - then;
  const m = Math.round(diffMs / 60_000);
  if (m < 1) return 'Just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return 'Yesterday';
  if (d < 14) return `${d} days ago`;
  return new Date(then).toLocaleDateString();
}

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return Date.now();
  }
}

/** `scanBook` for each folder. #7017 — a state.json that could not be read may be held by
 *  another program for a moment: such books get one more look, after one wait for all of
 *  them. A damaged file is not looked at again. `repairNotes`: see `repairVoicesNote`. */
async function scanBooks(
  folders: Array<[author: string, series: string, title: string]>,
  repairNotes = false,
): Promise<Array<LibraryBook | null>> {
  const rows: Array<LibraryBook | null> = [];
  const held: number[] = [];
  for (const [i, folder] of folders.entries()) {
    rows.push(await scanBook(...folder, repairNotes, () => held.push(i)));
  }
  if (held.length > 0) await recheckWait();
  for (const i of held) rows[i] = await scanBook(...folders[i], repairNotes);
  return rows;
}

async function scanBook(
  author: string,
  series: string,
  title: string,
  repairNotes: boolean,
  onHeld?: () => void,
): Promise<LibraryBook | null> {
  const bookDir = bookDirByDisplay(author, series, title);
  const manuscriptFile = findManuscriptFile(bookDir);
  const stateJson = stateJsonPath(bookDir);
  const castJson = castJsonPath(bookDir);
  const dotDir = dotAudiobook(bookDir);
  /* A stranded book (main absent, a backup beside it) still has state: the
     recovering read below returns the backup (#3625). */
  const hasState = existsSync(stateJson) || existsSync(`${stateJson}.bak.1`);
  const hasCast = existsSync(castJson);

  // Folder with neither manuscript nor state — skip as not-a-book.
  if (!manuscriptFile && !hasState) return null;

  let state: BookStateJson | null = null;
  let unreadable = false;
  if (hasState) {
    try {
      state = await readStateJsonWithRecovery(stateJson);
    } catch (e) {
      unreadable = true;
      if (!(e instanceof SyntaxError)) onHeld?.();
    }
    /* State files exist but none parsed (a stranded book whose backups are all
       torn): the same total loss as a torn main, so it reads the same. */
    if (!state) unreadable = true;
  }

  if (state) remember(bookDir, state);
  const bookId = state?.bookId ?? makeBookId(author, series, title);
  const idFromFolder = state?.bookId == null;
  const coverGradient = state?.coverGradient ?? deterministicGradient(bookId);
  /* Only surface coverImageUrl when both the state.json metadata AND
     the bytes are present. State without the file (or vice versa) means
     a half-completed fetch — the card falls back to the gradient until
     the next user-driven pick. */
  const coverImageUrl =
    state?.coverImage && existsSync(coverImagePath(bookDir))
      ? coverImageUrlFor(bookId, state.coverImage)
      : undefined;
  /* Legacy (plan 36) records carry no `source`, only `openLibraryId`. */
  const coverSource = coverImageUrl
    ? (state?.coverImage?.source ?? (state?.coverImage?.openLibraryId ? 'openlibrary' : null))
    : null;
  const coverFraming = coverImageUrl ? state?.coverImage?.framing : undefined;
  /* Excluded chapters (front/back-matter the user opted out of narrating)
     don't count toward the chapterCount or completion math — otherwise a
     12-chapter book with 2 excluded would stall at 10/12 forever. */
  const activeChapters = state?.chapters.filter((c) => !c.excluded) ?? [];
  const chapterCount = activeChapters.length;
  /* A chapter has audio when it has a LIVE take (same finder as book-state's
     completedSlugs): any live format, never a preserved `.previous` copy.
     `completedChapters` below adds the no-text chapters (#3507). */
  const audioCompletedChapters = manuscriptFile
    ? activeChapters.filter((c) => chapterAudioExists(audioDir(bookDir), c.slug)).length
    : 0;
  const lastWorkedOn = relativeTimeFromMs(mtimeMs(existsSync(dotDir) ? dotDir : bookDir));

  /* Cast-derived counts: characterCount = total cast entries; voiceCount =
     distinct voice ids (multiple characters can share a library voice). A
     malformed cast.json leaves counts at 0 — the surrounding status logic
     surfaces 'unreadable' separately when state.json itself fails to parse;
     cast.json being broken without state.json being broken is rare enough
     that we don't gate the whole row on it. */
  let castCharacterCount = 0;
  let castVoiceCount = 0;
  let castVoiceIds: string[] = [];
  if (hasCast) {
    try {
      const cast = await readJson<CastJsonForScan>(castJson);
      const characters = cast?.characters ?? [];
      castCharacterCount = characters.length;
      const voiceIds = new Set<string>();
      for (const c of characters) {
        const vid = voiceLinkId(c, characters);
        if (vid) voiceIds.add(vid);
      }
      castVoiceCount = voiceIds.size;
      castVoiceIds = [...voiceIds];
    } catch {
      /* ignore; counts stay at 0 */
    }
  }

  /* #7007 -- both filters cost no read of a book with a readable cast and no note. */
  if (repairNotes && state) {
    const add =
      !state.voicesWaiting &&
      !state.castConfirmed &&
      castCharacterCount === 0 &&
      existsSync(castReuseCarryoverJsonPath(bookDir));
    const remove = state.voicesWaiting === true && castCharacterCount > 0;
    /* `state` may be a backup's; then the next scan does it. */
    if ((add || remove) && (await readMainState(stateJson))) {
      try {
        await repairVoicesNote(bookDir, state.bookId ?? canonicalDirKey(bookDir), stateJson, add);
      } catch {
        /* best-effort -- the next scan retries. */
      }
    }
  }

  /* Runtime totals come from each chapter's <slug>.segments.json (written
     by the synthesis pipeline). We sum every chapter that has one — a
     partially-generated book reports the runtime it has so far. Returning
     undefined when the total is 0 keeps the card showing '—' rather than
     '0m' for books that haven't generated yet.

     Side mission on the same loop: lazy-backfill `audioModelKey` and
     `audioRenderedAt` onto state.chapters from each segments file. These
     fields landed in state.json with the engine-drift work (plan 35) but
     pre-existing books only have them inside segments.json — bringing
     them up to state.json on the next scan means subsequent chapter-list
     reads don't have to re-open every segments file just to compute
     drift. Shared helper because findBookBy also benefits when the
     book-state route is hit before a library scan has run. */
  let totalSec = 0;
  if (state) {
    /* srv-35 — lazy-migrate: mint a stable uuid for any chapter lacking
       one and persist once. Idempotent; subsequent scans are no-ops. Runs
       before the segments backfill so a freshly-uuid'd book is on disk
       even if the segments pass finds nothing to write. */
    const unminted = state.chapters.filter((c) => !c.uuid);
    if (ensureChapterUuids(state)) {
      try {
        /* #3400 — locked fresh-read merge (fills only chapters still lacking a
           uuid), then adopt whatever uuid won on disk so a concurrent mint
           can't leave this caller holding a different one. */
        const { merged } = await persistHealPatches(
          bookDir,
          state.bookId ?? canonicalDirKey(bookDir),
          unminted.map((c) => ({ id: c.id, slug: c.slug, set: { uuid: c.uuid } })),
        );
        for (const c of unminted) {
          const onDisk = merged?.chapters.find((m) => m.id === c.id && m.slug === c.slug);
          if (onDisk?.uuid) c.uuid = onDisk.uuid;
        }
      } catch {
        /* best-effort — the next scan retries; in-memory state already
           carries the uuids for this caller. */
      }
    }
    const result = await backfillAudioModelKeysFromSegments(bookDir, state);
    state = result.state;
    totalSec = result.totalSec;
  }
  const runtime = totalSec > 0 ? formatRuntime(totalSec) : undefined;

  /* An empty or malformed cast.json (characters: []) is NOT a confirmable
     cast — the analysis either didn't finish, was reset, or produced no
     characters. Treat it as if cast.json weren't there, so the status falls
     back to 'analysing' instead of stranding the book at the misleading
     'Cast confirmation' badge with no characters behind it. */
  const hasUsableCast = hasCast && castCharacterCount > 0;

  /* Per-chapter analysis cache (<library>/.analysis-cache/{manuscriptId}.json)
     records each chapter as Phase 1 completes. If the analysis aborted
     halfway — rate limit, crash, the user closed the tab mid-stream and
     came back — cast.json may already exist with characters even though
     some chapters never ran. Cross-check the cache against the active
     (non-excluded) chapter list so the badge surfaces 'analysing' until
     every chapter is actually analysed; that's the signal the resume
     button needs to be honest about what's still pending.

     Plan 287 spec 2.2 — "analysed" is `analysisCompleteFor` (a final roster,
     a current take per chapter, takes persisted), not an own-key count. It
     gates only a book that has never reached Confirm (`reachedConfirm`,
     decision F): a confirmed or generated book is never demoted by it. */
  let analysedChapterCount = 0;
  let analysisComplete = chapterCount === 0;
  let bookReachedConfirm = state?.castConfirmed === true;
  /* #3507 — active chapters with no narratable text and no live take. */
  let noTextCompletedChapters = 0;
  if (state?.manuscriptId) {
    try {
      const cache = await loadAnalysisCache(state.manuscriptId);
      for (const ch of activeChapters) {
        if (hasCurrentTake(cache, ch.id)) analysedChapterCount += 1;
      }
      analysisComplete = analysisCompleteFor(
        cache,
        activeChapters.map((c) => c.id),
      );
      bookReachedConfirm = reachedConfirm(state, cache);
      if (manuscriptFile) {
        const noText = new Set(noTextChapterIds(cache, activeChapters.map((c) => c.id)));
        /* #5319 — a chapter the user emptied counts like a no-text one. */
        const emptied = await honouredEmptiedChapterIds(state, cache, bookDir);
        noTextCompletedChapters = activeChapters.filter(
          (c) => (noText.has(c.id) || emptied.has(c.id)) && !chapterAudioExists(audioDir(bookDir), c.slug),
        ).length;
      }
    } catch {
      /* missing/corrupt cache → treat as nothing analysed */
    }
  }
  /* #3507 — generation skips a no-text chapter and counts it complete, so the
     card does too. */
  const completedChapters = audioCompletedChapters + noTextCompletedChapters;

  /* voices_pending — cast confirmed but generation not started. "Started" is
     derived from disk: any audio rendered, or any chapter carrying a durable
     failure marker. No persisted flag (see the design doc's Detection section).
     A no-text chapter alone is not a start (#3507).
     The single transient window (first chapter mid-render, 0 done / 0 failed)
     self-heals on the next completed-or-failed chapter. */
  const generationStarted =
    audioCompletedChapters > 0 || activeChapters.some((c) => c.generationState === 'failed');

  let status: LibraryBookStatus;
  if (unreadable) status = 'unreadable';
  else if (hasState && !manuscriptFile) status = 'orphaned';
  else if (!hasState && manuscriptFile) status = 'not_analysed';
  else if (state && (!hasUsableCast || (!bookReachedConfirm && !analysisComplete))) status = 'analysing';
  else if (state && !state.castConfirmed) status = 'cast_pending';
  else if (state && state.castConfirmed && !generationStarted && completedChapters < chapterCount)
    status = 'voices_pending';
  else if (state && state.castConfirmed && completedChapters < chapterCount) status = 'generating';
  else status = 'complete';

  /* Distinct progress signals for the two intermediate states:
       - 'analysing' shows analysed chapters / total (matches the analysing
         view's per-chapter ticks),
       - 'generating' shows completed chapters / total (audio files on
         disk, plus no-text chapters, #3507). Mixing them confused users
         who saw "Reading manuscript… 60%" on a book that had 60% of audio
         files but 0% of analysis. */
  const analysingProgress = chapterCount > 0 ? analysedChapterCount / chapterCount : 0;
  const generatingProgress = chapterCount > 0 ? completedChapters / chapterCount : 0;

  return {
    bookId,
    idFromFolder,
    ...(idFromFolder ? { folder: folderName(author, series, title) } : {}),
    title: state?.title ?? title,
    author: state?.author ?? author,
    series: state?.series ?? series,
    seriesPosition: state?.seriesPosition ?? null,
    isStandalone: state?.isStandalone ?? false,
    status,
    manuscriptId: state?.manuscriptId,
    chapterCount,
    completedChapters,
    characterCount: castCharacterCount,
    voiceCount: castVoiceCount,
    voiceIds: castVoiceIds,
    progress:
      status === 'analysing'
        ? analysingProgress
        : status === 'generating'
          ? generatingProgress
          : undefined,
    runtime,
    lastWorkedOn,
    coverGradient,
    coverImageUrl,
    coverSource,
    coverFraming,
    /* Plan 73 — surface state.json tags onto the wire. Default to []
       so books written before the field landed render an empty chip
       row rather than tripping the frontend's `book.tags.includes()`
       guard. */
    tags: Array.isArray(state?.tags) ? [...state!.tags] : [],
    /* fs-2 — surface the book language onto the wire, defaulting to 'en'
       at the seam so the card badge / filter pill never see undefined. */
    language: state ? bookStateLanguage(state) : normaliseBookLanguage(undefined),
    /* Task 8 (#2246) — the honest "is the language actually set?" signal.
       `language` above stays the resolved display value (an unset book still
       reads 'en' for the badge); `languageSet` is what the frontend uses to
       tell a book that really declared a language from one that never did.
       False for a null `state` (no state.json = nothing declared), mirroring
       `eligibleTtsEngines`'s fail-closed `[]`. */
    languageSet: state ? bookStateLanguageOrNull(state) !== null : false,
    /* Task 6 (#2246) — `eligibleTtsEngines` is client-authoritative (it gates
       "Proceed anyway", lockedToQwen, and the engine picker), so an unset
       book must NOT resolve to the most-permissive English set. Fail closed:
       `[]` when the language is null. Never throw — one unset book must not
       break the whole library scan (a null `state` — no state.json at all —
       keeps the historical default). */
    eligibleTtsEngines:
      state && bookStateLanguageOrNull(state) === null
        ? []
        : resolveEligibleEngines(
            state ? bookStateLanguage(state) : normaliseBookLanguage(undefined),
            ALL_TTS_ENGINES,
          ),
  };
}

export async function scanLibrary(): Promise<LibraryResponse> {
  ensureWorkspace();
  const authors: LibraryAuthor[] = [];
  const tree = listDirs(BOOKS_ROOT).map((authorName) => ({
    authorName,
    seriesDirs: listDirs(join(BOOKS_ROOT, authorName)).map((seriesName) => ({
      seriesName,
      titles: listDirs(join(BOOKS_ROOT, authorName, seriesName)),
    })),
  }));
  /* All books in one go, in the order of the tree. */
  const rows = await scanBooks(
    tree.flatMap((a) =>
      a.seriesDirs.flatMap((s) =>
        s.titles.map((title): [string, string, string] => [a.authorName, s.seriesName, title]),
      ),
    ),
    true,
  );
  for (const { authorName, seriesDirs } of tree) {
    const seriesList: LibrarySeries[] = [];
    for (const { seriesName, titles } of seriesDirs) {
      const books = rows.splice(0, titles.length).filter((b) => b !== null);
      if (books.length) {
        books.sort(
          (a, b) =>
            (a.seriesPosition ?? 0) - (b.seriesPosition ?? 0) || a.title.localeCompare(b.title),
        );
        // Attach series-memory summary using the already-scanned books (no re-scan).
        const inputs = await buildInputsFromBooks(books);
        const detail = deriveSeriesMemory(inputs);
        seriesList.push({ name: seriesName, books, seriesMemory: detail ? summarize(detail) : null });
      }
    }
    if (seriesList.length) {
      seriesList.sort((a, b) =>
        a.name === 'Standalones' ? 1 : b.name === 'Standalones' ? -1 : a.name.localeCompare(b.name),
      );
      authors.push({ name: authorName, series: seriesList });
    }
  }
  authors.sort((a, b) => a.name.localeCompare(b.name));
  return { authors };
}

/** Locate a book on disk by its slug-based bookId. Walks the three-level tree
    and reads each `.audiobook/state.json` to match. Used by the per-book
    routes (GET/PUT /api/books/:bookId/state). O(N) in books — fine for a
    single-user local install; can be replaced with an in-memory index later. */
export async function findBookByBookId(bookId: string): Promise<{
  bookDir: string;
  author: string;
  series: string;
  title: string;
  state: BookStateJson;
} | null> {
  return findBookBy((state) => state.bookId === bookId);
}

const folderName = (author: string, series: string, title: string): string =>
  `${author}/${series}/${title}`;

/** #7017 — every folder whose library row has `bookId` because the id was made from
    the folder path (`LibraryBook.idFromFolder`): an unreadable state, no state, or
    (`readable`) a state that names no bookId. Read-only. Walks
    the SAME real directory listing the scan does and only compares the derived id
    with the caller's, so the caller's string never becomes a path segment.
    `folder` is the row's `LibraryBook.folder`. */
export async function findDirsByFolderId(
  bookId: string,
): Promise<Array<{ dir: string; folder: string; readable: boolean }>> {
  ensureWorkspace();
  const out: Array<{ dir: string; folder: string; readable: boolean }> = [];
  for (const authorName of listDirs(BOOKS_ROOT)) {
    for (const seriesName of listDirs(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirs(join(BOOKS_ROOT, authorName, seriesName))) {
        if (makeBookId(authorName, seriesName, titleName) !== bookId) continue;
        /* scanBook inspects the SANITISED folder (bookDirByDisplay); judge and
           remove the same one, so skip a listed name that sanitises to another
           folder (`Vol..1` -> `Vol_1`, #3625 delta review 3). */
        const dir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        if (bookDirByDisplay(authorName, seriesName, titleName) !== dir) continue;
        const stateJson = stateJsonPath(dir);
        /* Same "is it a book, and does its state parse" as scanBook. */
        const hasState = existsSync(stateJson) || existsSync(`${stateJson}.bak.1`);
        if (!hasState && !findManuscriptFile(dir)) continue;
        const state = hasState ? await readStateJsonWithRecovery(stateJson).catch(() => null) : null;
        if (state?.bookId == null) {
          out.push({ dir, folder: folderName(authorName, seriesName, titleName), readable: state !== null });
        }
      }
    }
  }
  return out;
}

/** Locate the folder of a book with no PARSEABLE state - `unreadable` (state files
    exist, none parse) or `not_analysed` (a manuscript, no state) - by its bookId.
    Such a row's id is derived from its folder path, not from state, so
    `findBookByBookId` (which matches parseable state) can never find it. */
export async function findStatelessBookDirByBookId(bookId: string): Promise<string | null> {
  return (await findDirsByFolderId(bookId)).find((d) => !d.readable)?.dir ?? null;
}

/** Locate a book by its manuscriptId — used to re-hydrate the in-memory
    manuscript record after a server restart so the analysis route can
    resume from cache. */
export async function findBookByManuscriptId(manuscriptId: string): Promise<{
  bookDir: string;
  author: string;
  series: string;
  title: string;
  state: BookStateJson;
} | null> {
  return findBookBy((state) => state.manuscriptId === manuscriptId);
}

/** Each event in `.audiobook/change-log.json` for a single book, paired with
    the book's identifying info. Used by the workspace changelog aggregator
    to attach `bookId`/`bookTitle`/`author` to every event so the workspace
    Change log view can render cross-book context. */
export interface BookChangeLogEvents {
  bookId: string;
  bookTitle: string;
  author: string;
  events: unknown[];
}

/** Walk the books/ tree and yield each book's change-log entries. Books with
    no `.audiobook/change-log.json` are skipped silently — that's the normal
    state for a freshly-imported book that hasn't seen a logged action yet. */
export async function listAllChangeLogs(): Promise<BookChangeLogEvents[]> {
  ensureWorkspace();
  const out: BookChangeLogEvents[] = [];
  for (const authorName of listDirs(BOOKS_ROOT)) {
    for (const seriesName of listDirs(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirs(join(BOOKS_ROOT, authorName, seriesName))) {
        const dir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        const state = await readStateJsonWithRecovery(stateJsonPath(dir)).catch(() => null);
        if (!state) continue;
        const log = await readJson<{ events?: unknown[] }>(changeLogJsonPath(dir)).catch(
          () => null,
        );
        const events = log?.events ?? [];
        if (events.length === 0) continue;
        out.push({
          bookId: state.bookId,
          bookTitle: state.title,
          author: state.author,
          events,
        });
      }
    }
  }
  return out;
}

/* #6919 -- the ids each folder's state.json last held, so that a held folder can be told from
   the book that is looked up, and the folders already logged as unreadable. */
const lastRead = new Map<string, BookStateJson>();
const heldLogged = new Set<string>();

function remember(dir: string, { bookId, manuscriptId }: BookStateJson): void {
  lastRead.set(dir, { bookId, manuscriptId } as BookStateJson);
  heldLogged.delete(dir);
}

async function findBookBy(predicate: (state: BookStateJson) => boolean): Promise<{
  bookDir: string;
  author: string;
  series: string;
  title: string;
  state: BookStateJson;
} | null> {
  /* A heal that waited behind a writer which moved the book folder (a state
     PUT renaming it) reports `gone`: the dir it was handed no longer exists,
     so locate again rather than return the old `bookDir` — a caller writing
     there would `mkdir` the pre-rename folder back (#2165's split book). */
  let found = await findBookByOnce(predicate);
  for (let attempt = 0; found?.gone && attempt < 2; attempt++) {
    found = await findBookByOnce(predicate);
  }
  return found?.located ?? null;
}

async function findBookByOnce(predicate: (state: BookStateJson) => boolean): Promise<{
  located: {
    bookDir: string;
    author: string;
    series: string;
    title: string;
    state: BookStateJson;
  };
  gone: boolean;
} | null> {
  ensureWorkspace();
  /* A state.json that cannot be read (held by another program) says nothing
     about whose book its folder is. It matters only when no folder matches,
     because then "gone" is not proven (#6919). */
  const held: BookFolder[] = [];
  for (const authorName of listDirs(BOOKS_ROOT)) {
    for (const seriesName of listDirs(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirs(join(BOOKS_ROOT, authorName, seriesName))) {
        const dir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        const folder = { dir, author: authorName, series: seriesName, title: titleName };
        /* readStateJsonWithRecovery walks .bak.N on a corrupt main file
           so a torn write or schema-migration bug doesn't hide the book
           from per-book routes. A file no backup can replace does not parse:
           that folder is skipped, as one without a state.json is. */
        const raw = await readStateJsonWithRecovery(stateJsonPath(dir)).catch((err: unknown) => {
          if (!(err instanceof SyntaxError)) held.push(folder);
          return null;
        });
        if (raw) remember(dir, raw);
        if (raw && predicate(raw)) return located(folder, raw);
      }
    }
  }
  if (!held.length) return null;
  /* One wait for all of them together, not one per folder. */
  await recheckWait();
  let maybe = false;
  let known: string | undefined;
  for (const folder of held) {
    const raw = await readStateJsonWithRecovery(stateJsonPath(folder.dir)).catch((err: unknown) => {
      if (err instanceof SyntaxError) return null;
      if (!heldLogged.has(folder.dir)) {
        heldLogged.add(folder.dir);
        console.warn('[scan] state.json read failed', err);
      }
      const before = lastRead.get(folder.dir);
      if (before) {
        if (predicate(before)) known = folder.dir;
        maybe ||= predicate(before);
      } else {
        /* Never read: it may be any book. Its name does not say which: another book may have
           been renamed into it, and a held folder's cast is used for a voice. */
        maybe = true;
      }
      return null;
    });
    if (raw) remember(folder.dir, raw);
    if (raw && predicate(raw)) return located(folder, raw);
  }
  if (maybe) throw new BookLookupHeldError(known);
  return null;
}

type BookFolder = { dir: string; author: string; series: string; title: string };

async function located({ dir, author, series, title }: BookFolder, raw: BookStateJson) {
  /* Apply the same lazy backfill we run during library scan — so
     a user opening a specific book's detail page (without going
     through the library first) still gets the engine-drift
     upgrade. Cheap on books that have already been upgraded:
     the helper short-circuits to a no-op once every chapter
     carries audioModelKey. */
  const { state, gone } = await backfillAudioModelKeysFromSegments(dir, raw);
  return { located: { bookDir: dir, author, series, title, state }, gone: gone === true };
}

/** Walk every book and return its directory + parsed state.json. A thin
 *  all-books variant of `findBookBy` (which stops at the first match) used
 *  by the srv-32 sync-manifest INDEX, which needs each book's ISO
 *  `updatedAt` + chapter `audioRenderedAt` (the `LibraryBook` wire shape
 *  only carries a relative `lastWorkedOn`). Deliberately lean: a state.json
 *  read per book with backup recovery, NO per-chapter segments I/O — modern
 *  renders already stamp `audioRenderedAt` into state.json
 *  (finalize-chapter-write.ts), so the manifest signal is current without
 *  re-opening every segments file. Corrupt/unreadable books are skipped. */
export async function collectBooks(): Promise<Array<{ bookDir: string; state: BookStateJson }>> {
  ensureWorkspace();
  const out: Array<{ bookDir: string; state: BookStateJson }> = [];
  for (const authorName of listDirs(BOOKS_ROOT)) {
    for (const seriesName of listDirs(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirs(join(BOOKS_ROOT, authorName, seriesName))) {
        const dir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        const raw = await readStateJsonWithRecovery(
          join(dir, '.audiobook', 'state.json'),
        ).catch(() => null);
        if (raw) out.push({ bookDir: dir, state: raw });
      }
    }
  }
  return out;
}

type ChapterHealPatch = {
  id: number;
  slug: string;
  /** The chapter's uuid when the heal read it (undefined before a mint). */
  uuid?: string;
  /** The heal's own non-take field (`uuid`). The take fields are never carried
   *  here: they are derived from the segments file under the lock. */
  set: { uuid?: string };
  /** Fill the chapter's take fields from its segments file, re-derived under
   *  the lock instead of trusting a copy computed before the wait. */
  fromSegments?: boolean;
};

/* #7007 -- state.json itself: `null` when it is absent or cannot be read, never a `.bak.N` served
   for it. The note's repair must not write an older copy over the book's own file. */
const readMainState = (path: string) => readJson<BookStateJson>(path).catch(() => null);

/** #7007 -- give a book re-parsed by an older version its `voicesWaiting` note (`add`), or
 *  take away one beside a cast with rows. Same locks as the other heals, and everything is
 *  decided again under them: an analysis or a re-parse may have run since the scan looked.
 *  A waiting file that cannot be read, or is damaged, may hold voices and counts. */
async function repairVoicesNote(
  bookDir: string,
  lockKey: string,
  stateJson: string,
  add: boolean,
): Promise<void> {
  await withBookLock(lockKey, async () => {
    const unaddressed = isUnaddressedDir(bookDir);
    await updateStateJsonLocked(stateJson, async () => {
      /* Not the recovering read handed in: what is written is built on the main file. */
      const fresh = await readMainState(stateJson);
      if (!fresh || unaddressed || !!fresh.voicesWaiting === add) return null;
      const placed = await hasCastRows(bookDir);
      if (add) {
        if (fresh.castConfirmed || placed || !(await voicesAreWaiting(bookDir))) return null;
        return { ...fresh, voicesWaiting: true };
      }
      return placed ? { ...fresh, voicesWaiting: undefined } : null;
    });
  });
}

/** Persist self-heal fills as a locked, fresh-read merge (#3400). A heal reads
 *  state.json outside any lock and used to write it back whole, reverting a
 *  concurrent writer's chapter list (a restructure rewrites it under
 *  `withBookLock`). Here the book lock is taken (inline when this async
 *  context already holds it — see book-lock.ts), state.json is re-read, and
 *  each patch is applied only to a chapter that still has the same id + slug
 *  (and uuid, when both carry one), and only for fields still unset — so a
 *  concurrent mint or fill is never overwritten. Nothing is written for an
 *  unaddressed book or one whose journals cannot be classified, and no take
 *  field is filled for a slug a journal names (§4.4, R5-2). Returns the merged
 *  state (null when there were no patches or the file could not be read) and
 *  `gone` when the file could not be read under the lock. */
async function persistHealPatches(
  bookDir: string,
  lockKey: string,
  patches: ChapterHealPatch[],
): Promise<{ merged: BookStateJson | null; gone: boolean }> {
  if (patches.length === 0) return { merged: null, gone: false };
  return withBookLock(lockKey, async () => {
    /* R8-4: asked only once `book` is held. An unaddressed holder registers its
       folder before any take work, and its writes wait on this same key. */
    const unaddressed = isUnaddressedDir(bookDir);
    let changed = false;
    /* #3700 -- the fresh read + write sit inside the `state-json` leaf lock
       (`updateStateJsonLocked`), nested inside the book lock taken above. The
       callback only reads the segments and journal files; it takes no lock. */
    const result = await updateStateJsonLocked(stateJsonPath(bookDir), async (fresh) => {
      if (unaddressed) return null;
      const matched = new Map<BookStateJson['chapters'][number], ChapterHealPatch>();
      for (const ch of fresh.chapters) {
        const patch = patches.find(
          (p) => p.id === ch.id && p.slug === ch.slug && (!p.uuid || !ch.uuid || p.uuid === ch.uuid),
        );
        if (patch) matched.set(ch, patch);
      }
      /* The identity match above is id + slug + uuid, which a merge that keeps
         the primary chapter's three leaves intact while it drops its audio.
         So a segments-derived fill is re-derived from the file as it is NOW,
         under the lock: one read before the wait would stamp the old take's
         model / render date onto a chapter whose audio was just deleted. */
      const { derived, named } = await readSegmentsThenJournals(
        bookDir,
        [...matched].filter(([, patch]) => patch.fromSegments).map(([ch]) => ch),
      );
      if (named === 'skip-book') return null;
      const chapters = fresh.chapters.map((ch) => {
        const patch = matched.get(ch);
        if (!patch) return ch;
        /* The take fields fill through the leaf's rule (absent members only,
           never `audioTakeId`, nothing for a journal-named slug); `uuid` is the
           heal's own field. */
        const healed: typeof ch = healTakeFields(ch, derived.get(ch) ?? {}, named);
        if (patch.set.uuid !== undefined && !ch.uuid) healed.uuid = patch.set.uuid;
        const differs =
          healed.uuid !== ch.uuid ||
          TAKE_STATE_FIELDS.some((key) => healed[key] !== ch[key]);
        if (!differs) return ch;
        changed = true;
        return healed;
      });
      return changed ? { ...fresh, chapters } : null;
    });
    /* Absent under the lock = the file is gone (the folder was moved by a
       writer we queued behind) -- the caller must re-locate. */
    if (!result) return { merged: null, gone: true };
    return { merged: result, gone: false };
  });
}

let healJournalCheckGate: (() => Promise<void>) | null = null;

/** Test seam only: `gate` is awaited by a heal between its segments reads and
 *  its journal check, while it holds `book`. */
export function __setHealJournalCheckGateForTest(gate: (() => Promise<void>) | null): void {
  healJournalCheckGate = gate;
}

/** Test seam only: the locked merge, which production reaches through the
 *  backfill and the scan's uuid mint. */
export { persistHealPatches as __persistHealPatchesForTest };

/** Read each chapter's live segments, THEN ask which slugs the book's journals
 *  name (§4.4 "Read first, then check", R6-11): a commit writes its journal
 *  before it installs anything, so a read that saw installed segments still
 *  finds that journal. The caller holds `book` across both, and every journal
 *  unlink takes `book` (R7-1). A chapter with no readable segments file has no
 *  entry in `derived`. */
async function readSegmentsThenJournals(
  bookDir: string,
  chapters: BookStateJson['chapters'],
): Promise<{
  derived: Map<BookStateJson['chapters'][number], TakeFields>;
  named: ReturnType<typeof journalNamedSlugs>;
}> {
  const derived = new Map<BookStateJson['chapters'][number], TakeFields>();
  for (const ch of chapters) {
    const heal = await deriveSegmentsHeal(bookDir, ch).catch(() => null);
    if (heal) derived.set(ch, heal.derived);
  }
  await healJournalCheckGate?.();
  return { derived, named: journalNamedSlugs(audioDir(bookDir)) };
}

/** What `ch`'s segments file says the chapter's state.json fields should be, as
 *  a fill-only patch, plus the file's measured seconds. Null when there is no
 *  segments file. Takes no lock and checks no journal: a caller that fills from
 *  it reads through `readSegmentsThenJournals`, under `book`. */
async function deriveSegmentsHeal(
  bookDir: string,
  ch: BookStateJson['chapters'][number],
): Promise<{ durationSec: number; derived: TakeFields } | null> {
  const meta = await readJson<SegmentsJsonForScan>(
    livePartPath(audioDir(bookDir), ch.slug, 'segments'),
  );
  if (!meta) return null;
  const durationSec =
    typeof meta.durationSec === 'number' && Number.isFinite(meta.durationSec) ? meta.durationSec : 0;
  /* The take fields derive through the leaf (§4.4): the model key is the
     EFFECTIVE one (`effectiveAudioModelKey`), never the raw `meta.modelKey`.
     Duration backfill: legacy chapters and chapters rendered via code paths
     that pre-date generation.ts's state.json update block sit at the
     analysis-seeded '00:00' even after their MP3 is on disk; the segments file
     carries the real PCM-measured durationSec. A non-positive length is not a
     measurement, so it never fills (`healTakeFields` treats empty + '00:00' as
     equally unset). */
  const derived = deriveTakeFields(meta);
  if (!(durationSec > 0)) delete derived.duration;
  return { durationSec, derived };
}

/** Lazy-migrate `audioModelKey` and `audioRenderedAt` onto every chapter
    in `state.chapters` by reading the corresponding `audio/<slug>.segments.json`
    file. Used by both the library-scan path (where the segments read is
    free because we're already computing runtime) and the per-book detail
    path. Returns the (possibly upgraded) state and the total runtime
    seconds derived from the segments files. Writes state.json back to
    disk via writeJsonAtomic when any chapter actually changed, so steady-
    state callers pay no I/O.

    Excluded chapters are healed too (a backup restore can drop their
    `audioRenderedAt`, and restructure builds no audio op without it, #3919)
    but their seconds do not count toward the returned total. Tolerates
    missing segments files (chapter not rendered yet) and malformed JSON (skip silently — the next scan
    will retry). A chapter whose slug a take journal names is not filled, and an
    unaddressed book or one whose journals cannot be classified is not healed at
    all. updatedAt is intentionally not bumped because the
    backfill is a lossless metadata migration, not a user-driven change. */
export async function backfillAudioModelKeysFromSegments(
  bookDir: string,
  state: BookStateJson,
): Promise<{ state: BookStateJson; totalSec: number; gone?: boolean }> {
  /* A first look, outside any lock: the runtime total, and which chapters have
     anything absent that their segments could fill. Nothing is filled from it
     (so it needs no journal check), and most calls end here without `book`. */
  let totalSec = 0;
  const fillable: BookStateJson['chapters'] = [];
  for (const ch of state.chapters) {
    /* malformed segments file → skip */
    const heal = await deriveSegmentsHeal(bookDir, ch).catch(() => null);
    if (!heal) continue;
    if (!ch.excluded) totalSec += heal.durationSec;
    const filled: typeof ch = healTakeFields(ch, heal.derived, new Set());
    if (TAKE_STATE_FIELDS.some((key) => filled[key] !== ch[key])) fillable.push(ch);
  }
  if (fillable.length === 0) return { state, totalSec };

  const lockKey = state.bookId ?? canonicalDirKey(bookDir);
  return withBookLock(lockKey, async () => {
    /* What this caller gets if nothing can be written below: the same rules as
       the merge, decided under `book`. */
    let upgraded = state;
    if (!isUnaddressedDir(bookDir)) {
      const { derived, named } = await readSegmentsThenJournals(bookDir, fillable);
      if (named !== 'skip-book') {
        const chapters = state.chapters.map((ch) => {
          const fields = derived.get(ch);
          return fields ? healTakeFields(ch, fields, named) : ch;
        });
        upgraded = { ...state, chapters };
      }
    }
    try {
      /* #3400 — merge into a fresh read under the book lock rather than
         rewriting `state` (read long before, outside any lock): a chapter
         restructure that landed meanwhile must keep its chapter list. Only the
         chapters with something to fill are patched, if they still exist. */
      const patches: ChapterHealPatch[] = fillable.map((ch) => ({
        id: ch.id,
        slug: ch.slug,
        uuid: ch.uuid,
        set: {},
        fromSegments: true,
      }));
      const { merged, gone } = await persistHealPatches(bookDir, lockKey, patches);
      /* The state merged under the lock, not `upgraded`: a caller that waited
         behind a restructure must start from the post-restructure file, or its
         own write lands after it with the old chapter list (pass-7 1). */
      return { state: merged ?? upgraded, totalSec, ...(gone ? { gone } : {}) };
    } catch {
      /* Best-effort upgrade — a failed write just means the next call
         will try again. Return the upgraded shape in-memory so the
         current caller sees the fields even though disk hasn't caught
         up yet. */
      return { state: upgraded, totalSec };
    }
  });
}
