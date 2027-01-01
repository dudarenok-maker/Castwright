/* POST /api/books/:bookId/generation — SSE stream of GenerationTick events.

   Replaces the mocked streamGeneration. Loads the confirmed cast + cached
   analysis sentences, walks each target chapter, calls synthesiseChapter,
   then atomically writes:
     audio/<slug>.mp3             — concatenated PCM encoded as MP3 (LAME VBR V2)
     audio/<slug>.segments.json   — per-group timing metadata
   and updates the chapter's `duration` in .audiobook/state.json.

   Resumability: a chapter is "complete" iff an `.mp3` exists for it on
   disk. Partial chapters never land on disk because we hold the PCM in
   memory until the whole chapter is done.

   Pause semantics: when the client closes the SSE (Pause button), we DO NOT
   abort the chapter in flight — it finishes its remaining groups and persists
   its MP3. The outer loop checks `pauseRequested` between chapters and
   bails. Resume = new POST, picks up from disk state (the just-finished
   chapter has an MP3 now, so the loop starts on the next one). At connect
   time we replay `chapter_complete` ticks for every already-done chapter so
   a reconnecting client reconciles state in one round-trip. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { mkdir } from 'node:fs/promises';
import {
  audioDir,
  castJsonPath,
  manuscriptEditsJsonPath,
  queueJsonPath,
  stateJsonPath,
} from '../workspace/paths.js';
import { readQueueFile, writeQueueFile } from '../workspace/queue-migrate.js';
import { serializeQueueMutation } from '../workspace/queue-mutex.js';
import { setQueueEntryRenderingReader } from '../workspace/rendering-queue-entry-gate.js';
import {
  completeEntry,
  markAwaitingConfirm,
  markInProgress,
  resetEntryToQueued,
  setPaused,
  type QueueFile,
} from '../workspace/queue-io.js';
import { computeQwenKokoroFallbackSet, type QwenFallbackChar } from '../tts/qwen-fallback-set.js';
import { preventSleep, allowSleep } from '../system/prevent-sleep.js';
import { readJson } from '../workspace/state-io.js';
import {
  LOCK_CONTENTION_REQUEST_ERROR,
  isLockAcquisitionTimeout,
  withStateJsonLock,
} from '../workspace/file-lock.js';
import { BookStateUnreadableError } from '../workspace/book-state-unreadable.js';
import { BOOK_GONE, withBookOp } from '../workspace/book-op-lock.js';
import { busySentence } from './book-state.js';
import { runBookJob } from '../workspace/book-jobs.js';
import { readStateJsonWithRecovery, writeStateJsonAtomic } from '../workspace/state-migrate.js';
import {
  bookStateAudioFormat,
  requireBookStateLanguage,
  type BookStateJson,
} from '../workspace/scan.js';
import { expectedSpeechSec } from '../tts/expected-speech.js';
import { isNonEnglish, sidecarLanguageName, resolveEligibleEngines } from '../tts/language.js';
import { ALL_TTS_ENGINES } from '../tts/model-keys.js';
import { chapterAudioExists, commitScoring } from '../workspace/chapter-take.js';
import {
  COMMIT_STALL_ERROR,
  TakeNotCommittedError,
  __setCommitRetrySleepForTests,
  chapterNoProgressMs,
  commitRenderedTake,
  commitRetrySleep,
  replayCommittedTake,
  owedRevisionIdField,
  recordedRevisionIdField,
  takeDetailsPendingSentence,
  takeLandedDespiteFailure,
  type CommitAttempt,
} from './take-commit.js';
import { isNoTextChapter, loadAnalysisCache } from '../store/analysis-cache.js';
import { honouredEmptiedChapterIds } from '../workspace/emptied-chapters-io.js';
import { refreshCacheFromEdits } from '../store/analysis-cache-rebuild.js';
import {
  canonicalModelKeyForEngine,
  engineForModelKey,
  isTtsModelKey,
  selectTtsProvider,
  type TtsEngine,
  type TtsModelKey,
  type TtsProvider,
} from '../tts/index.js';
import { resolveCharacterEngine, computeUsedQwenTiers } from '../tts/per-character-engine.js';
import { nonEnglishEngineFor } from '../tts/clone-engines.js';
import { finalizeResultOf, prepareChapterAudio } from '../audio/finalize-chapter-write.js';
import { clearMismatchedDesignedVoices } from '../tts/verify-designed-voice-language.js';
import {
  getCachedUserSettings,
  getResolvedAutoStartSidecar,
  getLastKnownQwenInstallState,
  getResolvedSidecarUrl,
} from '../workspace/user-settings.js';
import { appendTelemetry } from '../tts/resource-telemetry.js';
import { probeSidecarHealth } from './sidecar-health.js';
import { forceSidecarRecycle, getActiveSupervisor } from '../tts/sidecar-supervisor.js';
import { abortInFlightSplice } from './chapter-job-coordination.js';
import { openChapterStartSpan } from './generation-chapter-start.js';
import {
  synthesiseChapter,
  ChapterStallError,
  type CastCharacter,
} from '../tts/synthesise-chapter.js';
import { hydrateCastReusedVoices } from '../tts/hydrate-reused-voice-workspace.js';
import { withoutDeadSlots } from '../workspace/borrowed-voice-link.js';
import { markLinkedCloneSlots } from '../tts/mark-linked-clone-slots.js';
import { loadCastIdHistoryRechecked } from '../store/cast-id-history.js';
import { computeRunQwenNeeds, type RunQwenNeedsInput } from '../tts/qwen-run-needs.js';
import { loadRunNeedsCastIdHistory } from '../tts/qwen-run-needs-history.js';
import { buildChapterTitleNarration } from '../tts/chapter-title-narration.js';
import { recordBatchThroughput, recordChapterThroughput } from '../tts/generation-stats.js';
import {
  ensureSidecarEngineReady,
  reconcileResidentQwenTiers,
  SIDECAR_ENGINES,
} from '../tts/ensure-sidecar-loaded.js';
import { preflightQwenLoad } from '../tts/qwen-render-preflight.js';
import { qwenPreflightModel } from '../tts/qwen-preflight-model.js';
import {
  asrEnabled,
  resolveAsrRerecords,
  resolveAsrSampleEvery,
  buildCastNameAllowlist,
} from '../tts/segment-asr-qa.js';
import { describeSynthesisError, newCascadeState, recordNonFatal } from './generation-error.js';
import type { FailureCode } from './failure-taxonomy.js';
import { FAILURE_REMEDIATIONS } from './failure-remediations.js';
import { AVG_CHAPTER_BYTES, diskGuardMode, evaluateDiskGuard } from '../workspace/disk-guard.js';
import { configValue } from '../config/resolver.js';
import { scoreBook } from '../audio/render-integrity/aggregate.js';
import {
  setActiveGenerationBooksProvider,
  setJobEpochReader,
  setQualityRenderCounter,
  isAnyGenerationActive,
  isOtherGenerationActive,
  isDesignOrMintActive,
  isQualityRenderKnownActive,
  readSpliceEpoch,
} from '../gpu/active-generation-gate.js';
import { keepForRunStart } from '../gpu/evict-idle-tts.js';
import { parseReviewRequest, INVALID_REVIEW, type ReviewRequest } from './review-request.js';

export const generationRouter = Router();

/** The phase a no-progress stall names. */
type StallPhase = 'synthesis' | 'assembly' | 'commit';

/* What a chapter's failure path needs to know about its take (#4320, D2). */
interface RenderAttempt extends CommitAttempt {
  /** The finalized chapter's `afterChapterFinalized`; runs once. */
  followUp: () => void;
}

/* #4320 — the wait between commit retries lives in take-commit.ts. */
export { __setCommitRetrySleepForTests };

/* srv-36 — render-integrity score pass, wired to every chapter-done seam.
   Re-scores the WHOLE book on each chapter completion so centroids incorporate
   all rendered audio (not just the single just-finished chapter). Single-flight
   per bookId so concurrent triggers never race duplicate work + the
   centroids.json write; a trigger that finds a pass in flight is queued
   (`pendingScoring`). Non-fatal: a scoring failure must never break
   generation. */
const scoringInFlight = new Map<string, Promise<void>>();

/** Who asked for a score pass: a render's finalized chapter, a splice or QA repair
    (`partial`), or the resume-scoring route. */
export type ScoringSource = 'render' | 'partial' | 'resume';

type ScoringChapter = { id: number; slug: string; uuid?: string };

/** A chapter a queued trigger named: by `uuid`, or, for a chapter with none, by its `id`
    and `slug` together (#4320, R7-12, R8-6). A restructure may renumber the slugs before
    the queued pass starts. */
type ChapterRef = { uuid: string } | { id: number; slug: string };

/** One queued re-run (#4320, R6-1). */
interface PendingScoringPass {
  runModelKey: TtsModelKey | undefined;
  /** Keyed by the ref's own identity, so merged triggers name a chapter once. */
  justFinalizedChapters: Map<string, ChapterRef>;
  /** The triggers merged into the entry; empty for a mismatch-requested re-run. */
  sources: Set<ScoringSource>;
  /** #4321 — only a mid-pass take mismatch asked for this entry, so its pass asks for no
      further one. A trigger merging in clears it: new triggers always re-arm. */
  mismatchRequested: boolean;
}

/* Per book, oldest first, one entry per distinct `runModelKey` (the resume route's absent
   key is its own value): `scoreBook` applies the key to every character with lines in the
   entry's chapters, which decides its audition tier, so two keys are never merged. */
const pendingScoring = new Map<string, PendingScoringPass[]>();

/** True when a score pass is in flight on a book other than `bookId`. */
function otherBookScoringInFlight(bookId: string): boolean {
  return [...scoringInFlight.keys()].some((k) => k !== bookId);
}

/** #4445 — true while work OTHER than `bookId`'s own render may be using a Qwen tier: a render on
    another book, any splice or QA repair, any voice design or variant mint (any book), or another
    book's score pass. The
    run's own render is excluded on purpose (its `keep` set protects it). */
function otherTierWorkActive(bookId: string): boolean {
  return isOtherGenerationActive(bookId) || otherBookScoringInFlight(bookId);
}

/** #4445 — a generation-path reconcile never drops the 1.7B while any Quality render is live.
    `ctx.keep` is computed per chapter POST, so after a mid-run tier change it can be stale
    (keep17:false) while a same-book sibling renders on the 1.7B, and `otherTierWorkActive` leaves
    that sibling out. The 0.6B half is not guarded here: it is covered by the same-book union
    (`sameBookTierUnion`: a live sibling's `RunningJob.tierNeeds`, so a character RAISED to Quality
    at run start with 2+ workers keeps the 0.6B a sibling still renders on) and by the post-score
    keep re-read from the queue. What stays accepted is a character LOWERED after the sibling
    deregistered (the next chapter renders it on the 0.6B, nothing declared it yet): one reload
    and retry. */
function keepQualityResident<K extends { keep17: boolean }>(keep: K): K {
  return isQualityRenderKnownActive() && !keep.keep17 ? { ...keep, keep17: true } : keep;
}

/** #4557 / #4560 — a book's tier keep: `base` (a run's own needs) ∪ the `tierNeeds` of this
    book's registered, NON-aborted jobs. `fullCast` stands in when a live job declared no
    `tierNeeds` (an unknown never narrows) and, only when `ownScorePassFallsBack`, when this
    book's own score pass is in flight (its audition renders on tiers of RENDERED chapters, which
    a run's needs exclude; the post-score reconcile runs INSIDE that pass, so it never sets the
    flag). Shared by the run-start and the post-score reconcile. */
function sameBookTierUnion(
  bookId: string,
  base: { keep06: boolean; keep17: boolean },
  fullCast: { keep06: boolean; keep17: boolean },
  ownScorePassFallsBack: boolean,
): { keep06: boolean; keep17: boolean } {
  const live = [...(inFlightByBook.get(bookId) ?? [])].filter((j) => !j.controller.signal.aborted);
  if ((ownScorePassFallsBack && scoringInFlight.has(bookId)) || live.some((j) => !j.tierNeeds)) {
    return fullCast;
  }
  return {
    keep06: base.keep06 || live.some((j) => j.tierNeeds?.keep06),
    keep17: base.keep17 || live.some((j) => j.tierNeeds?.keep17),
  };
}

/** The keep a generation-path reconcile resolves right after its `GET /health` round trip
    (`reconcileResidentQwenTiers` calls this): null (skip) when work other than this book's own
    registered in that round trip. An empty `union` (nothing left to render) falls to `whenEmpty`
    (the run-start keep, for the post-score reconcile; null = skip). A resolved keep that is
    still empty is null too, never both tiers evicted on a computed-empty keep (D3). */
function keepAfterHealth<E extends object>(
  bookId: string,
  union: { keep06: boolean; keep17: boolean },
  whenEmpty: { keep06: boolean; keep17: boolean } | null,
  extra?: E,
): ({ keep06: boolean; keep17: boolean } & E) | null {
  if (otherTierWorkActive(bookId)) return null;
  const base = union.keep06 || union.keep17 ? union : (whenEmpty ?? union);
  const keep = keepQualityResident({ ...extra, ...base } as { keep06: boolean; keep17: boolean } & E);
  return keep.keep06 || keep.keep17 ? keep : null;
}

/** #4560 — builds the post-score reconcile's `recomputeKeep`: the book's needs read when the
    reconcile runs, from a FRESH `.queue.json` read (plain read, no lock) and the POST's cast,
    analysis and cast-id history. P is this book's still-pending entries with no target term; only
    the finished job's OWN entry is left out (by `finishedQueueEntryId`, else, for a back-compat job
    with no entry, the finished chapter's `in_progress` entries), so a re-queue of the finished
    chapter, even a claimed one, counts at its stamp (plan 293 §2.7). A queue
    read or helper throw falls back to the full cast (`fullCastKeep`): an unknown never narrows. */
export function makePostScoreKeepRecompute(
  input: Omit<RunQwenNeedsInput, 'targetChapterIds' | 'queueEntries'> & {
    finishedChapterId: number;
    /** The finished job's own queue entry id; null for a back-compat job (chapter + status match). */
    finishedQueueEntryId: string | null;
    fullCastKeep: { keep06: boolean; keep17: boolean };
  },
): () => Promise<{ keep06: boolean; keep17: boolean }> {
  const { finishedChapterId, finishedQueueEntryId, fullCastKeep, ...needsInput } = input;
  return async () => {
    try {
      const queueEntries = (await readQueueFile(queueJsonPath())).entries.filter(
        (e) =>
          finishedQueueEntryId != null
            ? e.id !== finishedQueueEntryId
            : !(e.bookId === input.bookId && e.chapterId === finishedChapterId && e.status === 'in_progress'),
      );
      return computeRunQwenNeeds({ ...needsInput, targetChapterIds: [], queueEntries });
    } catch (e) {
      console.warn(
        '[generation] post-score tier recompute failed; keeping the full cast tiers:',
        (e as Error).message,
      );
      return fullCastKeep;
    }
  };
}

/* The post-audition tier reconcile. Injected so a test can count this call apart from a
   render's run-start reconcile, which is the same function. */
const reconcileAfterAuditions: typeof reconcileResidentQwenTiers = (...args) =>
  reconcileResidentQwenTiers(...args);
let postAuditionReconcile = reconcileAfterAuditions;

/** Test-only — replace the score pass's post-audition reconcile; `null` restores it. */
export function __setPostAuditionReconcileForTests(
  reconcile: typeof reconcileResidentQwenTiers | null,
): void {
  postAuditionReconcile = reconcile ?? reconcileAfterAuditions;
}

type QwenTiers = { keep06: boolean; keep17: boolean };

export type ScoringTrigger = {
  bookId: string;
  bookDir: string;
  /** The book's full chapter list. A queued trigger takes each just-finalized chapter's
      `uuid` from it. */
  chapters: ScoringChapter[];
  justFinalizedSlugs: Iterable<string>;
  /** #3524 — the model key of the run this pass follows; scoring resolves a
      character's current engine from it (see scoreBook's `runModelKey`). Omitted by the
      resume route, which has no run. */
  runModelKey?: TtsModelKey;
} & (
  | {
      source: 'render';
      /** This run's keep at its start (the book's unfinished chapters' needs, K(book),
          #1393). Used verbatim when `recomputeKeep` is absent (it protects an in-flight
          sibling chapter's tier, see `reconcileAfterRender`), and as the post-score
          fall-back when the recomputed needs are empty. */
      keep: QwenTiers;
      /** #4560 — when present (the chapter-finalize path), the post-score reconcile does
          NOT use `keep` verbatim: it calls this when the pass finishes and reconciles
          against a keep FUNCTION (this result ∪ this book's live non-aborted jobs'
          `tierNeeds`). */
      recomputeKeep?: () => Promise<QwenTiers>;
      /** #4560 — the full cast's tiers: the union's fall-back when a live same-book job
          declared no `tierNeeds`. Defaults to `keep`. */
      fullCastKeep?: QwenTiers;
    }
  /* Neither has a run's keep to supply. */
  | { source: 'partial' | 'resume' }
);

/** What a pass runs after its auditions, given the tiers `scoreBook` used. */
type PostAudition = (usedQwenTiers: QwenTiers) => Promise<void>;

interface ScoringPass {
  runModelKey: TtsModelKey | undefined;
  /** The chapters to score and the ones to stamp; `current` is the pass's own lease's list. */
  select: (current: ScoringChapter[]) => {
    chapters: ScoringChapter[];
    justFinalizedSlugs: Iterable<string>;
  };
  /** Called as the pass starts, before its auditions; null for a pass that never
      reconciles. */
  atStart: (() => PostAudition) | null;
  /** #4321 — see `PendingScoringPass`. */
  mismatchRequested: boolean;
}

/* Hardening: re-assert Qwen tier hygiene AFTER a render's audition pass. The
   run-start `reconcileResidentQwenTiers` fires at the start of each
   chapter's POST; the between-chapters
   Option-B audition can transiently pull a base tier the render doesn't
   use (a legacy segments file with no stamped modelKey → the 0.6B audition
   fallback), which would then linger co-resident with the 1.7B synth (the
   8GB-card OOM). On the generation path the keep is NOT the capture from the
   chapter's POST (minutes stale by now, #1393): `recomputeKeep` re-reads the
   book's needs from a fresh `.queue.json` (this book's still-pending entries, only the
   just-finished job's own entry left out), and the reconcile gets a keep FUNCTION that
   unions that with this book's live non-aborted jobs' `tierNeeds` when it is
   called, right after `/health` (#4559). A live same-book job with no `tierNeeds`
   falls back to the full cast; the run-start own-score-pass fall-back is NOT
   applied (this IS that pass). A back-compat `*` job rendering several chapters is
   still registered here and its `tierNeeds` includes the finished chapter: a
   safe-direction over-keep, deliberately not excluded. Without `recomputeKeep`
   the run's `keep` is used verbatim — NOT the finalized-chapters view scoreBook
   sees, which misses an in-flight sibling chapter's tier and would evict it
   mid-render (Finding 2). reconcile only evicts tiers NOT in the target set, so the
   in-use tier stays warm and a mixed-tier book keeps both. Best-effort; skipped when
   the run uses no Qwen tier.

   It is skipped while work other than this book's own render is active
   (`otherTierWorkActive`): `keep` is K(book) at the run's start, and the keep resolved
   here is the book's needs re-read now, unioned with every live same-book job's
   `tierNeeds` (`sameBookTierUnion`), so a sibling's tiers are protected (#4445) even
   after a mid-run tier change; `keepQualityResident` additionally never drops the
   1.7B while a Quality render is live. A 0.6B can still be evicted when a character is
   lowered to Standard (this score pass, one worker, qa.speaker.enabled: the next
   chapter renders it on the 0.6B after this job deregistered, so nothing declared it yet);
   that costs a reload and retry and is accepted.
   Two residual windows remain, each costing at most one cold reload: (a) after this
   synchronous read the reconcile awaits `GET /health` (`ensure-sidecar-loaded.ts`)
   before it posts `/unload`, so a job registering in that round trip loses its tier
   (narrowed here by the keep function's post-`/health` re-read);
   (b) between a Fix-audio batch's per-chapter splice POSTs nothing is registered, so a
   pass finishing in that gap drops the tier at the chapter boundary. */
async function reconcileAfterRender(
  trigger: Extract<ScoringTrigger, { source: 'render' }>,
): Promise<void> {
  const { bookId, keep: runStartKeep, recomputeKeep } = trigger;
  if (otherTierWorkActive(bookId)) return;
  if (recomputeKeep) {
    /* #4560 — re-read the book's needs NOW (not the capture from the chapter's POST), then
       resolve the keep again right after `/health` (#4559). No own-score-pass fall-back here:
       this reconcile runs inside this book's own score pass, so it would always fire. */
    const needs = await recomputeKeep();
    const fullCast = trigger.fullCastKeep ?? runStartKeep;
    /* After the book's last chapter the union is empty: fall back to the keep computed at this
       run's start (owner decision on #1393), so a tier only the audition pulled is
       still evicted and the tiers the run used stay. */
    await postAuditionReconcile(() =>
      keepAfterHealth(bookId, sameBookTierUnion(bookId, needs, fullCast, false), runStartKeep),
    );
    return;
  }
  if (runStartKeep.keep06 || runStartKeep.keep17) {
    await postAuditionReconcile(keepQualityResident(runStartKeep));
  }
}

/** One synchronous read of the leaf gate: is any render, splice or QA repair running, and
    how many have ever registered. */
function sampleTierGate(): { active: boolean; epoch: number | null } {
  return { active: isAnyGenerationActive(), epoch: readSpliceEpoch() };
}

/* #4235 / #4320 (E9, E11, E13) — a resume pass has no run to protect, so it reconciles
   against scoreBook's own precise usedQwenTiers, and only when no render, splice or QA
   repair of ANY book was running at the pass's start or is running now, and none
   registered in between: one may be using a tier scoreBook did not see. The start sample
   catches a job that was already running and has since ended; the epoch catches one that
   registered and released in between (a render's gap between chapter POSTs). A `null`
   epoch counts as moved. Another book's score pass (its auditions render on the same
   sidecar, at that book's tiers) is neither a render nor a splice, so it is read from
   `scoringInFlight` too. So is a voice design or variant mint (`isDesignOrMintActive`):
   the reconcile's `/unload` nulls the VoiceDesign model and the 1.7B Base under it
   (#4445). All of it is read synchronously, right before the call: the reconcile acts on
   the one shared sidecar, so it is decided at the moment it runs, not at request time. */
async function reconcileAfterResume(
  bookId: string,
  usedQwenTiers: QwenTiers,
  atStart: ReturnType<typeof sampleTierGate>,
): Promise<void> {
  const now = sampleTierGate();
  if (
    atStart.active ||
    now.active ||
    atStart.epoch === null ||
    now.epoch === null ||
    atStart.epoch !== now.epoch
  ) {
    console.warn(
      `[generation] resume score pass for ${bookId} left the Qwen tiers as they are: a render, splice or QA repair ran during it, or that cannot be told`,
    );
    return;
  }
  if (otherBookScoringInFlight(bookId) || isDesignOrMintActive()) return;
  if (usedQwenTiers.keep06 || usedQwenTiers.keep17) {
    await postAuditionReconcile(keepQualityResident(usedQwenTiers));
  }
}

/* #4320 (E7) — the reconcile of a pass that STARTS AT ONCE. A partial job's run key says
   nothing about the tiers a render needs, so its pass never reconciles. */
function atStartReconcile(trigger: ScoringTrigger): ScoringPass['atStart'] {
  switch (trigger.source) {
    case 'render':
      return () => () => reconcileAfterRender(trigger);
    case 'resume':
      return () => {
        const atStart = sampleTierGate();
        return (usedQwenTiers) => reconcileAfterResume(trigger.bookId, usedQwenTiers, atStart);
      };
    case 'partial':
      return null;
  }
}

const chapterRefKey = (ref: ChapterRef): string =>
  'uuid' in ref ? `uuid:${ref.uuid}` : `chapter:${ref.id}:${ref.slug}`;

/** The book's pending entry of this run key; a new one, marked `mismatchRequested` as
    given, is appended when there is none. */
function pendingEntry(
  bookId: string,
  runModelKey: TtsModelKey | undefined,
  mismatchRequested: boolean,
): PendingScoringPass {
  const queue = pendingScoring.get(bookId) ?? [];
  pendingScoring.set(bookId, queue);
  let entry = queue.find((e) => e.runModelKey === runModelKey);
  if (!entry) {
    entry = { runModelKey, justFinalizedChapters: new Map(), sources: new Set(), mismatchRequested };
    queue.push(entry);
  }
  return entry;
}

/** Add the chapters these slugs name to a pending entry. */
function addPendingChapters(
  bookId: string,
  entry: PendingScoringPass,
  slugs: Iterable<string>,
  chapters: ScoringChapter[],
): void {
  for (const slug of slugs) {
    const chapter = chapters.find((c) => c.slug === slug);
    if (!chapter) {
      console.warn(
        `[generation] queued score pass for ${bookId}: no chapter has the slug ${slug}; skipped`,
      );
      continue;
    }
    const ref: ChapterRef = chapter.uuid
      ? { uuid: chapter.uuid }
      : { id: chapter.id, slug: chapter.slug };
    entry.justFinalizedChapters.set(chapterRefKey(ref), ref);
  }
}

/** Merge a trigger into its book's pending entry of the same run key, or append one. */
function queueScoringTrigger(trigger: ScoringTrigger): void {
  const entry = pendingEntry(trigger.bookId, trigger.runModelKey, false);
  entry.mismatchRequested = false;
  entry.sources.add(trigger.source);
  addPendingChapters(trigger.bookId, entry, trigger.justFinalizedSlugs, trigger.chapters);
}

/* #4321 — chapters whose take changed mid-pass had their writes dropped: queue them again
   at the pass's own run key. An entry a trigger already queued there keeps its re-arm. */
function queueMismatchRerun(
  bookId: string,
  runModelKey: TtsModelKey | undefined,
  slugs: string[],
  chapters: ScoringChapter[],
): void {
  addPendingChapters(bookId, pendingEntry(bookId, runModelKey, true), slugs, chapters);
}

/** The slugs a queued entry's chapters have now: by `uuid`, else by `id` and `slug`. */
function currentSlugs(
  bookId: string,
  refs: Iterable<ChapterRef>,
  current: ScoringChapter[],
): string[] {
  const slugs: string[] = [];
  for (const ref of refs) {
    const chapter = current.find((c) =>
      'uuid' in ref ? c.uuid === ref.uuid : c.id === ref.id && c.slug === ref.slug,
    );
    if (chapter) slugs.push(chapter.slug);
    else {
      console.warn(
        `[generation] queued score pass for ${bookId}: ${chapterRefKey(ref)} matches no chapter now; skipped`,
      );
    }
  }
  return slugs;
}

/* Start the book's oldest queued re-run, if any. A queued pass never reconciles (E8): what
   its triggers knew about the tiers dates from when they were queued. Synchronous up to the
   new in-flight marker (J5): what it must await runs inside its own job. */
function startQueuedScoringPass(bookId: string): void {
  const queue = pendingScoring.get(bookId);
  const next = queue?.shift();
  if (queue?.length === 0) pendingScoring.delete(bookId);
  if (!next) return;
  console.log(
    `[generation] starting a queued score pass for ${bookId} (${
      [...next.sources].join(', ') || 'take mismatch'
    })`,
  );
  void startScoringPass(bookId, {
    runModelKey: next.runModelKey,
    select: (current) => ({
      chapters: current,
      justFinalizedSlugs: currentSlugs(bookId, next.justFinalizedChapters.values(), current),
    }),
    atStart: null,
    mismatchRequested: next.mismatchRequested,
  });
}

/* Register and run one score pass, setting the book's in-flight marker before returning.
   Returns the registration, which settles once the pass is a registered job.

   SSE wiring (round-2 plan-review fix — see the plan's architectural-limit
   note): `onRosterKnown`/`onCharacterScored` push ticks via
   `broadcastToBook`, which fans out to every subscriber of every
   currently in-flight job for this book, looked up LIVE from
   `inFlightByBook` — NOT captured here. This is a best-effort overlay for
   whatever portion of the run overlaps active generation; once every job
   for the book has drained, there is no open stream left to push a tick
   through, and the pass keeps working silently in the background (the
   static "X of Y checked so far" + Resume-scoring affordance covers that
   case instead — see qa-report.ts). */
function startScoringPass(bookId: string, pass: ScoringPass): Promise<unknown> {
  /* Tracked across the onCharacterScored callback (mirroring scoring_progress
     below) so the terminal scoring_complete broadcast can carry the final
     charactersChecked/charactersOnRoster per the documented GenerationTick
     contract, instead of just mismatchCount. */
  let finalCharactersChecked = 0;
  let finalCharactersOnRoster = 0;
  /* #3711 — the whole score pass is a registered `scoring` job (a folder move is
     refused while it runs) and scores `lease.bookDir`, not the trigger's folder: the
     lease is resolved under book-op, so it is the book's CURRENT folder. Registration
     starts synchronously, before the single-flight entry is set. */
  const registration = runBookJob(bookId, 'scoring', async (lease) => {
    const afterAuditions = pass.atStart?.();
    const { chapters, justFinalizedSlugs } = pass.select(lease.state.chapters);
    const result = await scoreBook(lease.bookDir, chapters, justFinalizedSlugs, {
      runModelKey: pass.runModelKey,
      /* #4321 — the job holds no book-op; the pass writes in short spans (R7-8). */
      commit: (fn) => withBookOp(bookId, fn, { backfill: false, hintDir: lease.bookDir }),
      onRosterKnown: (total) => {
        finalCharactersOnRoster = total;
        broadcastToBook(bookId, { type: 'scoring_started', charactersOnRoster: total });
      },
      onCharacterScored: (characterId, index, total) => {
        finalCharactersChecked = index;
        finalCharactersOnRoster = total;
        broadcastToBook(bookId, {
          type: 'scoring_progress',
          characterId,
          charactersChecked: index,
          charactersOnRoster: total,
        });
      },
    });
    /* #4321 — a mismatch-requested re-run never asks for another: a chain re-arms once. */
    if (!pass.mismatchRequested && result.casMismatchedSlugs) {
      queueMismatchRerun(bookId, pass.runModelKey, result.casMismatchedSlugs, chapters);
    }
    broadcastToBook(bookId, {
      type: 'scoring_complete',
      charactersChecked: finalCharactersChecked,
      charactersOnRoster: finalCharactersOnRoster,
      mismatchCount: result.mismatchCount,
    });
    await afterAuditions?.(result.usedQwenTiers);
  });
  const run = registration
    .then(async (reg): Promise<void> => {
      /* A book that is gone (deleted, or unresolvable by id) is not scored; say
         so, or a skipped score pass leaves no trace at all. */
      if (reg === BOOK_GONE) {
        console.warn(`[generation] render-integrity score pass skipped: book ${bookId} not found`);
        return;
      }
      await reg.done;
    })
    // generation.ts has NO `log`/`logger` symbol — it logs via console.warn throughout.
    .catch((e) => console.warn(`[generation] render-integrity score pass failed: ${String(e)}`))
    .finally(() => {
      /* #4320 (J5) — the hand-off: no await between clearing the marker and setting it
         for the next queued pass, so no trigger can start a second pass in between. */
      scoringInFlight.delete(bookId);
      startQueuedScoringPass(bookId);
    });
  scoringInFlight.set(bookId, run);
  return registration;
}

/** Score the book. With no pass of it in flight, the pass starts at once and this resolves
    once its `scoring` job is registered; otherwise the trigger is queued as a re-run
    (#4320) and this resolves immediately. */
export async function triggerScoring(trigger: ScoringTrigger): Promise<void> {
  if (!configValue('qa.speaker.enabled')) return;
  /* No await may precede this check: it decides whether the pass starts at once (J5). */
  if (scoringInFlight.has(trigger.bookId)) {
    queueScoringTrigger(trigger);
    return;
  }

  /* Fire-and-forget: kick the score pass off and return once it is registered — the
     caller (chapter-completion / resume path) must NOT await the pass. scoreBook
     can make unbounded blocking sidecar calls (the audition-centroid path
     renders the sample K=12× + ECAPA-embeds each, per too-thin/bimodal
     character), and it feeds no progress to the per-chapter no-progress
     watchdog. Awaiting it here turned a slow-but-progressing score pass into
     a 720s assembly stall on the 8GB box (#1029). The pass is non-fatal
     (.catch) and self-cleaning (.finally); a stale verdict file just gets
     overwritten on the next trigger's pass. Waiting for the registration means a
     render's token is never released before scoring's is held. */
  const registration = startScoringPass(trigger.bookId, {
    runModelKey: trigger.runModelKey,
    select: () => ({
      chapters: trigger.chapters,
      justFinalizedSlugs: trigger.justFinalizedSlugs,
    }),
    atStart: atStartReconcile(trigger),
    mismatchRequested: false,
  });
  await registration.then(
    () => undefined,
    () => undefined,
  );
}

/** Test-only — `triggerScoring` is deliberately fire-and-forget (same
 *  rationale as the inline comment above: scoreBook can make unbounded
 *  blocking sidecar calls, so the chapter-finalize/resume callers must never
 *  await it directly). Tests that need to observe an effect of the
 *  background run (a reconcile call, a broadcast, a written file) await this
 *  instead of `triggerScoring` itself. Waits for the queued re-runs too, and
 *  resolves immediately (undefined) if no run is in flight for `bookId`. */
export async function __awaitScoringSettled(bookId: string): Promise<void> {
  for (let run = scoringInFlight.get(bookId); run; run = scoringInFlight.get(bookId)) await run;
}

export async function afterChapterFinalized(ctx: {
  bookId: string;
  bookDir: string;
  chapters: ScoringChapter[];
  /** GH #1436 fix — the chapter whose OWN take was just committed and
      triggered THIS call. This caller is invoked exactly once per chapter
      completion, synchronously after that chapter's commit span has been
      released (segments.json AND, if applicable, embeddings.json already
      landed).
      That makes it the one place with unambiguous, first-hand knowledge of
      THIS chapter's own attempt outcome, independent of whether the
      book-wide scoreBook re-score below starts for this call (it
      can be queued behind a concurrently in-flight sibling's run via
      `scoringInFlight`). See the write below and `scoreBook` in
      aggregate.ts for the full rationale. */
  justFinalized: { id: number; slug: string };
  /** The id of the take that commit made live: the attempted marker's compare-and-swap id. */
  newTakeId: string;
  /** The Qwen base tier(s) this book's unfinished chapters use at this run's start (K(book):
      elevate-only like routeFor, narrowed to the chapters still to render, #1393) — computed once
      and threaded here so the post-audition reconcile evicts only tiers NO chapter of this book
      will use.
      NOT derived from the finalized-chapters-only score pass, which can't see
      an in-flight sibling chapter's tier (the Finding-2 race). */
  keep: { keep06: boolean; keep17: boolean };
  /** #4560 — forwarded to `triggerScoring` (see there). */
  recomputeKeep?: () => Promise<{ keep06: boolean; keep17: boolean }>;
  fullCastKeep?: { keep06: boolean; keep17: boolean };
  /** #3524 — the run's model key, forwarded to `triggerScoring`. */
  runModelKey?: TtsModelKey;
}) {
  /* This guard is intentionally DUPLICATED with `triggerScoring`'s own
     `qa.speaker.enabled` check below, rather than relocated there (round-3
     fix) — both callers get independent protection, so a future third
     caller of `triggerScoring` that forgets its own gating can't silently
     inherit this one's. */
  if (!configValue('qa.speaker.enabled')) return;

  /* GH #1436 fix — stamp THIS chapter's own "attempted" sentinel here,
     whatever its embed step did, and BEFORE `triggerScoring`'s single-flight gate.
     Previously `scoreBook` stamped the sentinel for EVERY chapter in the
     full book list on EVERY call — including concurrently-rendering sibling
     chapters that had only reached `finalize-chapter-write.ts`'s
     segments.json write, not yet its embeddings.json write, at the instant a
     DIFFERENT chapter's completion triggered a book-wide re-score. That
     produced a transient false "embed failed" reading for a chapter that was
     simply still finishing its own render (see qa-report.ts's
     chaptersEmbedFailed). Writing it here, scoped to ONLY `ctx.justFinalized`
     and independent of whether the scoreBook call below actually executes
     this time (it may be queued behind another), closes both
     the premature-stamp race AND the narrower risk of this chapter going
     without its own attempted stamp until a queued pass runs. */
  /* #4321 — through `commitScoring`: a later commit that already replaced the take
     leaves the marker unwritten. A span that fails costs the marker, not the pass. */
  try {
    await withBookOp(
      ctx.bookId,
      (book) =>
        commitScoring(book, [{ slug: ctx.justFinalized.slug, scoredTakeId: ctx.newTakeId, attempted: true }]),
      { backfill: false, hintDir: ctx.bookDir },
    );
  } catch (err) {
    console.warn(`[generation] ${ctx.justFinalized.slug}: the attempted marker was not written:`, err);
  }

  await triggerScoring({
    source: 'render',
    bookId: ctx.bookId,
    bookDir: ctx.bookDir,
    chapters: ctx.chapters,
    justFinalizedSlugs: [ctx.justFinalized.slug],
    keep: ctx.keep,
    recomputeKeep: ctx.recomputeKeep,
    fullCastKeep: ctx.fullCastKeep,
    runModelKey: ctx.runModelKey,
  });
}

/* srv-17c — in-worker recovery for a sidecar that dies mid-synth. A host-RAM
   recycle (plan 143), a crash, or an OOM drops the connection on the in-flight
   `/synthesize` (or returns the drain-503 from a recycling sidecar) — both
   surface as a `transient` error AFTER `withTtsRetry`'s short budget exhausts.
   The srv-17b readiness gate only protects the NEXT chapter; the one already
   mid-synth would otherwise fail + abort the run (recovered only by a later
   manual Retry / boot sweep — the ch36/ch46 drops). So on a transient throw we
   ride out the supervisor respawn via `ensureSidecarEngineReady` and re-render
   the chapter on its own worker, up to this many times before falling through
   to the normal fatal path (so a genuinely-dead sidecar still surfaces and we
   never loop forever). CUDA-poison carries `poisoned:true` → `transient:false`,
   so it is excluded here and still surfaces immediately (only a restart fixes
   a poisoned context). */
const MAX_RECYCLE_RECOVERIES = 2;

/* Pre-assembly per-sentence QA gate retry budget (segment-qa.ts). How many
   times a `suspect` sentence is re-recorded before keeping the best take.
   Default 2; `0` disables the gate (byte-identical to pre-gate). */
function resolveSegmentQaRerecords(): number {
  return configValue<number>('qa.seg.maxRerecords');
}

/* ASR content-QA pass (srv-31) — resolvers shared with the repair route live in
   segment-asr-qa.ts (asrEnabled / resolveAsrRerecords / resolveAsrSampleEvery /
   buildCastNameAllowlist). OFF by default via SEG_ASR_ENABLED. */

/* side-11 item 2 — soft recycle at the chapter boundary, or between two batches
   mid-chapter (#6728). The sidecar raises `recycle_pending` in /health once
   committed-private memory crosses the SOFT threshold (SIDECAR_RECYCLE_SOFT_MB,
   below the hard watchdog ceiling). Reading it there lets us trigger a CLEAN
   recycle (POST /recycle → drain → respawn) with nothing of this chapter in
   flight — earlier than the hard ceiling (sustained RTF) and without cutting a
   synth. Best-effort throughout: a flaky/timed-out health read or recycle POST
   must NEVER block or fail generation — the hard watchdog remains the backstop. */
const BOUNDARY_RECYCLE_PROBE_TIMEOUT_MS = 2_000;
const RECYCLE_POST_TIMEOUT_MS = 3_000;

async function getSidecarRecyclePending(): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BOUNDARY_RECYCLE_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${getResolvedSidecarUrl()}/health`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => ({}))) as { recycle_pending?: unknown };
    return body.recycle_pending === true;
  } catch {
    return false; // unreachable / timeout — let generation proceed
  } finally {
    clearTimeout(timer);
  }
}

/* True only when the sidecar accepted the request in time. It answers before it
   drains, so a slow answer means a hung sidecar, which must not hold the chapter. */
async function triggerSidecarRecycle(): Promise<boolean> {
  try {
    const res = await fetch(`${getResolvedSidecarUrl()}/recycle`, {
      method: 'POST',
      signal: AbortSignal.timeout(RECYCLE_POST_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false; // best-effort — the hard watchdog still recycles if this never lands
  }
}

/* Per-chapter job tracker. Each entry is a RunningJob: one AbortController +
   a Set of currently-attached SSE subscribers. Designed so the server-side
   work outlives any single client connection — a browser reload closes the
   client's SSE but the job keeps generating, and the post-reload client
   re-subscribes to receive subsequent ticks. The audio that's already on
   disk shows up in the catch-up replay every new subscriber gets at attach
   time, so a user who reloads mid-run sees both the completed chapters
   AND the live progression of the in-flight one(s).

   Concurrency model (queue-sole): the queue dispatcher fires one POST per
   chapter, so jobs are keyed by `${bookId}::${chapterId}` and N concurrent
   chapters run uniformly across all books — including sibling chapters of the
   same book. A forced request for chapter X displaces only chapter X's prior
   job, never sibling chapter Y.

   Pause semantics live on POST /pause now, not on SSE close. SSE close
   only unsubscribes the closing observer; a job keeps running until either
   (a) it finishes, (b) /pause is called (aborts every job for the book), or
   (c) a regen POST (chapterIds + force) displaces THIS chapter's job. */
interface Subscriber {
  send: (ev: unknown) => void;
  res: Response;
}

interface RunningJob {
  controller: AbortController;
  subscribers: Set<Subscriber>;
  bookId: string;
  /** The chapter this job renders. Under the queue-sole-concurrency model
      (one queue worker = one chapter) every dispatcher POST carries exactly
      one chapter, so a job's identity is `${bookId}::${chapterId}`. The
      legacy/back-compat path (no chapterIds, or a multi-id caller) walks all
      targets sequentially under a single job keyed `${bookId}::*` — its
      chapterId is null. */
  chapterId: number | null;
  /** Plan 102 — workspace queue entry id this job is processing. Carried
      back on every broadcast tick (including `resume_from`) so the
      frontend dispatcher can correlate ticks to the right queue row even
      when entries from different books interleave. Null when this job
      started outside the queue surface (legacy callers; back-compat). */
  queueEntryId: string | null;
  /** Loud-fallback gate — true when the dispatcher re-dispatched this entry
      AFTER the user confirmed its Qwen→Kokoro fallback. The worker skips the
      gate (renders straight through) for a confirmed entry, so a confirm →
      re-claim → re-enter cycle doesn't re-prompt. Default false. */
  fallbackConfirmed: boolean;
  /** Plan 285/286 — the request's A/B review intent (null when absent). Stamps
      `reviewChapter: true` on THIS job's live chapter_complete, and is passed
      to finalize for the chapter actually rendered with review (a job with
      `review` renders exactly one chapter; replayed chapters never finalize,
      so no per-chapter guard is needed). */
  review: ReviewRequest | null;
  /** The chapter the loop is currently synthesising. Set at the top of
      each loop iteration and cleared on chapter_complete / break. Used
      by the catch-up replay so a post-reload subscriber's UI immediately
      knows which chapter is in flight, rather than waiting for the next
      progress tick (which can be 30+ s away on a long narrator block). */
  currentChapterId: number | null;
  /** Last per-chapter progress emission, replayed for new subscribers so
      they see something better than "queued" for the in-flight chapter
      until the next live tick lands. Cleared on chapter_complete. */
  lastProgressTick: {
    chapterId: number;
    characterId: string | null;
    progress: number;
    currentLine: number;
    totalLines: number;
  } | null;
  /** Bug E — run-level aggregates injected into every broadcast tick so
      the global header pill can keep moving (counters AND heartbeat)
      even when the user has navigated to a different book. Without
      these on the wire, the frontend's chapters-slice cross-book guard
      drops per-chapter ticks and the pill freezes at its open-time
      snapshot, eventually flipping to "Stalled" after 30 s. */
  runTotal: number;
  /** Stable for the life of the run — count of non-excluded chapters
      that already had audio on disk at job start AND are NOT being
      (re)generated in this run. The dynamic `done` count is
      `runDoneBase + completedThisRun.size`. */
  runDoneBase: number;
  /** True once another job was concurrently registered at any point during
      this job's life — i.e. this chapter's render genuinely overlapped
      wall-clock with a sibling (same book or a different one). Drives the
      QA-cost telemetry gate below: a static generationWorkers===1 config
      read can't see actual cross-book concurrency (two books each configured
      for 1 worker, generating simultaneously) or a mid-run worker-count
      change — this tracks the real thing instead. Set in registerJob, never
      cleared, so once a chapter's wall time overlapped another render its QA
      sub-costs stay tainted for the rest of this job's life. */
  hadSibling: boolean;
  /** #4079 — this run uses the Quality (1.7B) base tier (a Quality run, or any
      character set to Quality): `usedQwenTiers.keep17`. Read through the
      active-generation gate by the render lease, which only holds a tier a
      Quality render uses. Absent/false for a Kokoro-only or standard run. */
  usesQuality17?: boolean;
  /** #4557 — the Qwen tiers THIS job's own run needs (`runNeeds`, not the
      book-wide union `K`, so the union does not feed on itself). Read by a later
      same-book run's reconcile keep. Absent = unknown, which makes that run fall
      back to the full cast. */
  tierNeeds?: { keep06: boolean; keep17: boolean };
  /** Chapter ids the loop has reported chapter_complete for in this
      run. The frontend reads `runDone` as `runDoneBase + this.size`. */
  completedThisRun: Set<number>;
  /** Chapter ids currently between first synthesise tick and
      chapter_complete / chapter_failed. */
  runInProgress: Set<number>;
  /** #3711 — un-awaited promises this job started that write the book
      (`afterChapterFinalized`). The registered `render` job awaits them with
      `Promise.allSettled` before it resolves, so the render token is released only
      after scoring's own token is held (no move can slip between the two). */
  children: Promise<unknown>[];
}

/** #3711 — await every child the job started, INCLUDING ones pushed while earlier ones
    were being awaited (a plain `Promise.allSettled(job.children)` snapshots the array). */
export async function drainChildren(job: RunningJob): Promise<void> {
  let seen = 0;
  while (seen < job.children.length) {
    const batch = job.children.slice(seen);
    seen += batch.length;
    await Promise.allSettled(batch);
  }
}

/* Primary registry — one entry per in-flight chapter, keyed
   `${bookId}::${chapterId}` (or `${bookId}::*` for the back-compat
   sequential job). The queue dispatcher fires one POST per chapter, so the
   queue's N workers map directly onto N concurrent chapter jobs across all
   books — including multiple chapters of the SAME book. A forced request for
   chapter X displaces only chapter X's prior job, never a sibling chapter Y
   of the same book. */
const inFlightByChapter: Map<string, RunningJob> = new Map();

/* Secondary index — every job for a book, used ONLY by (a)
   `isGenerationActive(bookId)` and (b) the subscribe/reload path (a bare
   resume subscribes to ALL of the book's in-flight jobs) and (c) /pause
   (aborts EVERY job for the book). Kept in lock-step with inFlightByChapter
   on register/deregister. */
const inFlightByBook: Map<string, Set<RunningJob>> = new Map();

function chapterKey(bookId: string, chapterId: number | null): string {
  return `${bookId}::${chapterId == null ? '*' : chapterId}`;
}

/* fs-26 — let the splice route displace an in-flight generation of the same
   chapter (and the back-compat `*` job that may be rendering it) before it
   reads the chapter's audio for splicing, so the two never race on the same
   files. Aborting is idempotent; a no-op when nothing is in flight. */
export function abortInFlightChapterJob(bookId: string, chapterId: number): void {
  inFlightByChapter.get(chapterKey(bookId, chapterId))?.controller.abort();
  inFlightByChapter.get(chapterKey(bookId, null))?.controller.abort();
}

/* srv-16 — `serializeQueueMutation` (workspace/queue-mutex.ts, shared with the queue
   routes since #4029) serialises every server-side `.queue.json` read-modify-write: per-chapter
   completion below, the fallback park (`markQueueEntryAwaitingConfirmOnDisk`), the srv-12
   orphan-recovery reset, the recycle-storm pause. */

/* srv-16 — mark a chapter's queue entry done from the SERVER once the chapter
   is actually rendered + persisted, instead of relying solely on the frontend
   dispatcher POSTing /complete on stream close. The frontend path is fragile:
   a hard server kill (the 2026-05-30 OOM incident) or a closed tab bypasses it,
   leaving rendered chapters stuck `in_progress` forever (`done` never climbs,
   and on the next boot they look like orphans to re-dispatch). Idempotent: a
   missing entry (frontend already removed it, or it was a force-regen with no
   queue row) is a no-op. */
async function markQueueEntryDoneOnDisk(entryId: string, chapterId: number): Promise<void> {
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      if (!before.entries.some((e) => e.id === entryId)) return; // already gone — frontend won the race.
      await writeQueueFile(queueJsonPath(), completeEntry(before, entryId, 'done'));
    } catch (err) {
      console.warn(
        `[generation] failed to mark queue entry ${entryId} (chapter ${chapterId}) done: ${
          (err as Error).message
        }`,
      );
    }
  });
}

/* Loud-fallback gate — park a chapter's queue entry on `awaiting_confirm` from
   the SERVER once the worker detects an undesigned-voice Qwen→Kokoro fallback,
   stamping the affected characters for the modal. Serialised through the same
   chain as the done-flip so it can't race the srv-12 orphan-reset / srv-16
   done-flip. Idempotent: a missing entry (already gone) or one no longer
   in_progress is a no-op (markAwaitingConfirm guards both). */
async function markQueueEntryAwaitingConfirmOnDisk(
  entryId: string,
  fallbackCharacters: QwenFallbackChar[],
): Promise<void> {
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      const after = markAwaitingConfirm(before, entryId, fallbackCharacters);
      if (after !== before) await writeQueueFile(queueJsonPath(), after);
    } catch (err) {
      console.warn(
        `[generation] failed to park queue entry ${entryId} on fallback confirm: ${
          (err as Error).message
        }`,
      );
    }
  });
}

/* #6598 — queue entries whose request passed the pause check and has not registered its job yet. */
const startingQueueEntries = new Map<Response, string>();

/* #6598 — true while a job renders this queue entry, or is about to. An aborted job is not rendering. */
function isQueueEntryRendering(entryId: string): boolean {
  for (const id of startingQueueEntries.values()) if (id === entryId) return true;
  for (const job of inFlightByChapter.values()) {
    if (job.queueEntryId === entryId && !job.controller.signal.aborted) return true;
  }
  return false;
}
setQueueEntryRenderingReader(isQueueEntryRendering);

/* #6598 — a refused render has no job, so nothing else puts its `in_progress` entry back if the page's
   `/complete` never arrives. An entry another job renders is left alone. */
function requeueRefusedEntry(file: QueueFile, entryId: string): QueueFile {
  return isQueueEntryRendering(entryId) ? file : resetEntryToQueued(file, entryId);
}

/* #4075 — monotonic count of registrations, so the gate's quiet-poll rule can
   see a render chapter that registered and released between two polls. */
let jobEpoch = 0;

function registerJob(key: string, job: RunningJob): void {
  jobEpoch += 1;
  /* side-11 investigation (2026-07-06) — an overnight generation was found
     asleep for ~7h after Windows entered Modern Standby mid-run. Hold the
     system awake for as long as ANYTHING is in flight, across every book —
     engage on the first job to register (no-op if one is already active),
     release only once the LAST job anywhere has deregistered. */
  if (inFlightByChapter.size === 0) preventSleep();
  inFlightByChapter.set(key, job);
  let set = inFlightByBook.get(job.bookId);
  if (!set) {
    set = new Set();
    inFlightByBook.set(job.bookId, set);
  }
  set.add(job);
  /* Live concurrency signal for the QA-cost telemetry gate (see `hadSibling`
     on RunningJob) — mark EVERY currently in-flight job, not just the new
     arrival: a job that was alone when it registered but now has a sibling
     is genuinely overlapping too, starting from this instant. Global across
     inFlightByChapter (all books), matching how the queue dispatcher's N
     workers map onto N concurrent chapter jobs. */
  if (inFlightByChapter.size > 1) {
    for (const j of inFlightByChapter.values()) j.hadSibling = true;
  }
}

function deregisterJob(key: string, job: RunningJob): void {
  /* Only drop the primary entry if it still points at THIS job — a newer
     regen of the same chapter may have already displaced us. */
  if (inFlightByChapter.get(key) === job) {
    inFlightByChapter.delete(key);
  }
  const set = inFlightByBook.get(job.bookId);
  if (set) {
    set.delete(job);
    if (set.size === 0) inFlightByBook.delete(job.bookId);
  }
  if (inFlightByChapter.size === 0) allowSleep();
}

/** Test-only — register a minimal fake `RunningJob` for `bookId` carrying
 *  the given subscribers, so tests can exercise `broadcastToBook`'s
 *  fan-out/de-dup behavior directly (via `inFlightByBook`) without driving
 *  a real SSE POST end-to-end. Returns a cleanup function that deregisters
 *  the job — call it once the test is done so the fake job doesn't leak
 *  into `inFlightByBook` for later tests sharing this module's state. */
export function __registerFakeJobForTest(
  bookId: string,
  subscribers: { send: (ev: unknown) => void; res: Response }[],
  usesQuality17 = false,
  tierNeeds?: { keep06: boolean; keep17: boolean },
): (() => void) & { abort: () => void } {
  const key = `${bookId}::test-${Math.random().toString(36).slice(2)}`;
  const job: RunningJob = {
    usesQuality17,
    tierNeeds,
    controller: new AbortController(),
    subscribers: new Set(subscribers),
    bookId,
    chapterId: null,
    queueEntryId: null,
    fallbackConfirmed: false,
    review: null,
    currentChapterId: null,
    lastProgressTick: null,
    runTotal: 0,
    runDoneBase: 0,
    completedThisRun: new Set(),
    runInProgress: new Set(),
    hadSibling: false,
    children: [],
  };
  registerJob(key, job);
  return Object.assign(() => deregisterJob(key, job), { abort: () => job.controller.abort() });
}

/** True when any generation job is currently in flight for the book. Exposed
    so sibling routes can refuse operations that would race the write path
    (chapter-audio reject restore would clobber a mid-render file). */
export function isGenerationActive(bookId: string): boolean {
  return (inFlightByBook.get(bookId)?.size ?? 0) > 0;
}

/** fs-1 — true when ANY book has a generation job in flight. The upgrade gate
    refuses to swap the running code out from under an active render. Returns the
    busy book ids so the 409 can name them. */
export function activeGenerationBooks(): string[] {
  const out: string[] = [];
  for (const [bookId, set] of inFlightByBook) {
    if (set.size > 0) out.push(bookId);
  }
  return out;
}

/* Register this module's own accessor into the stateless leaf gate
   (../gpu/active-generation-gate.ts) so gpu/evict-idle-tts.ts can read
   "is any render in flight" without statically importing this heavy route
   module — that import would close a cycle through tts/index.ts ->
   tts/sidecar.ts. See active-generation-gate.ts's file header for the
   fail-closed contract this registration satisfies. */
setActiveGenerationBooksProvider(activeGenerationBooks);
setJobEpochReader(() => jobEpoch);
setQualityRenderCounter(() => {
  let n = 0;
  for (const j of inFlightByChapter.values()) if (j.usesQuality17 === true) n += 1;
  return n;
});

function broadcast(job: RunningJob, ev: unknown): void {
  /* Inject run-level aggregates into every outgoing tick (Bug E).
     Done = chapters that were already on disk at job-start (not in
     scope for this run) PLUS chapters this run has completed.
     InProgress = chapters between first synthesise tick and
     chapter_complete / chapter_failed.

     Plan 102 — also stamp `queueEntryId` on every tick (when this job is
     queue-driven) so the frontend dispatcher can correlate ticks back to
     the queue row regardless of which book the user is currently viewing. */
  const enriched =
    ev && typeof ev === 'object'
      ? {
          ...(ev as Record<string, unknown>),
          runDone: job.runDoneBase + job.completedThisRun.size,
          runTotal: job.runTotal,
          runInProgress: job.runInProgress.size,
          ...(job.queueEntryId ? { queueEntryId: job.queueEntryId } : {}),
        }
      : ev;
  for (const sub of job.subscribers) {
    try {
      sub.send(enriched);
    } catch {
      /* A subscriber whose socket already died is harmless to skip — the
         cleanup hook on req.on('close') will drop it from the Set on its
         own tick. We don't want one dead socket to abort the broadcast
         for the rest of the room. */
    }
  }
}

/** srv-36 hardening — push an arbitrary tick to every client currently
 *  subscribed to ANY of this book's in-flight jobs. Unlike `broadcast`
 *  (one job → its subscribers), this fans out to every live job for the
 *  book, because `scoreBook` re-scores the whole book, not one chapter.
 *  De-duplicated by underlying `res`: the bare-resume reconnect path
 *  (below, in the subscribe branch) can register the SAME client's
 *  {send,res} as a distinct Subscriber into MULTIPLE sibling jobs for one
 *  book, and without de-duping that client would receive one copy of this
 *  tick per sibling job. Unlike `broadcast`, ticks pushed here are NOT
 *  enriched with the run-level aggregates (runDone/runTotal/queueEntryId) —
 *  those are per-job concepts and a scoring tick isn't scoped to one. */
function broadcastToBook(bookId: string, ev: unknown): void {
  const jobs = inFlightByBook.get(bookId);
  if (!jobs) return;
  const uniqueSubs = new Map<Response, Subscriber>();
  for (const job of jobs) {
    for (const sub of job.subscribers) uniqueSubs.set(sub.res, sub);
  }
  for (const sub of uniqueSubs.values()) {
    try {
      sub.send(ev);
    } catch {
      /* A subscriber whose socket already died is harmless to skip — see
         broadcast()'s identical rationale above. */
    }
  }
}

function endAllSubscribers(job: RunningJob, finalEv?: unknown): void {
  for (const sub of job.subscribers) {
    if (finalEv) {
      try {
        sub.send(finalEv);
      } catch {
        /* see broadcast() */
      }
    }
    try {
      sub.res.end();
    } catch {
      /* socket already closed */
    }
  }
  job.subscribers.clear();
}

interface GenerationRequestBody {
  modelKey?: unknown;
  chapterIds?: unknown;
  force?: unknown;
  /** Plan 102 — workspace queue entry id this POST is fulfilling. Optional
      for back-compat (existing callers don't set it; pre-plan-102 servers
      ignored the field). When present, the server stores it on the
      RunningJob and stamps every broadcast tick + the resume_from ack
      with it so the frontend dispatcher can correlate ticks back to the
      right queue row. */
  queueEntryId?: unknown;
  /** Loud-fallback gate — set by the dispatcher when it re-dispatches an entry
      the user has CONFIRMED for Qwen→Kokoro fallback, so the worker renders
      straight through instead of re-parking it. Optional / back-compat. */
  fallbackConfirmed?: unknown;
  /** Plan 285 — see ReviewRequest. */
  review?: unknown;
}

generationRouter.post('/:bookId/generation', async (req: Request, res: Response) => {
  const { bookId } = req.params;
  const body = (req.body ?? {}) as GenerationRequestBody;

  /* Plan 285 — a review render must name exactly one chapter. Rejected with a
     JSON 400 BEFORE the SSE headers flush; the client already turns a non-OK
     response into chapter_failed + idle (api.ts realStreamGeneration). */
  const parsedReview = parseReviewRequest(body.review);
  if (parsedReview === INVALID_REVIEW) {
    return res
      .status(400)
      .json({ error: 'invalid_review', message: 'review must be { characterId, triggeredBy }.' });
  }
  if (parsedReview !== undefined) {
    const ids = Array.isArray(body.chapterIds) ? body.chapterIds : [];
    if (ids.length !== 1 || typeof ids[0] !== 'number' || !Number.isInteger(ids[0])) {
      return res.status(400).json({
        error: 'review_requires_single_chapter',
        message: 'A review render must name exactly one chapter.',
      });
    }
  }
  const review: ReviewRequest | null = parsedReview ?? null;

  /* #6598 — a paused queue starts no render, whichever tab asks. Only the queue dispatcher sends a
     `queueEntryId`. Read inside the serializer so a pause still being written counts. Before the SSE
     headers, and before anything that could abort a running job. The same span settles the entry:
     back to `queued` when refused, `in_progress` when not (`/start` marks no entry that is not
     rendering). */
  const entryIdToCheck = body.queueEntryId;
  if (typeof entryIdToCheck === 'string') {
    let paused: boolean | null = null;
    try {
      await serializeQueueMutation(async () => {
        const before = await readQueueFile(queueJsonPath());
        paused = before.paused;
        if (!paused && !res.destroyed) {
          startingQueueEntries.set(res, entryIdToCheck);
          res.once('close', () => startingQueueEntries.delete(res));
        }
        const after = paused
          ? requeueRefusedEntry(before, entryIdToCheck)
          : markInProgress(before, entryIdToCheck);
        if (after !== before) await writeQueueFile(queueJsonPath(), after);
      });
    } catch (e) {
      console.warn(
        paused === null
          ? '[generation] queue file unreadable, rendering without the pause check:'
          : `[generation] failed to update queue entry ${entryIdToCheck} at the pause check:`,
        (e as Error).message,
      );
    }
    if (paused) {
      return res.status(409).json({
        error:
          'The queue is paused, so this chapter was not started. Resume the queue to render it.',
        code: 'queue_paused',
      });
    }
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const send = (payload: unknown) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  if (!isTtsModelKey(body.modelKey)) {
    send({
      type: 'chapter_failed',
      errorReason:
        'modelKey must be a supported TTS model id (e.g. coqui-xtts-v2, gemini-2.5-flash).',
    });
    send({ type: 'idle' });
    return res.end();
  }
  const modelKey: TtsModelKey = body.modelKey;
  const engine = engineForModelKey(modelKey);
  const force = body.force === true;
  const requestedIds = Array.isArray(body.chapterIds)
    ? (body.chapterIds.filter((n) => typeof n === 'number' && Number.isInteger(n)) as number[])
    : null;
  /* Plan 102 — workspace queue entry id this POST is fulfilling. Optional;
     null when called outside the queue surface. Stored on the RunningJob
     and stamped on every broadcast tick + the resume_from ack. */
  const queueEntryId = typeof body.queueEntryId === 'string' ? body.queueEntryId : null;
  const fallbackConfirmed = body.fallbackConfirmed === true;
  /* #6919 -- the frame of a run that could not go on. It names the chapter a one-chapter request
     is for, and says so when the reason is that the book's file is held. */
  const couldNotStart = (e: unknown) => ({
    type: 'chapter_failed' as const,
    ...(requestedIds?.length === 1 ? { chapterId: requestedIds[0] } : {}),
    errorReason: isLockAcquisitionTimeout(e)
      ? LOCK_CONTENTION_REQUEST_ERROR
      : e instanceof BookStateUnreadableError
        ? e.message
        : 'Could not start the render.',
  });

  let provider;
  try {
    provider = selectTtsProvider(modelKey);
  } catch (e) {
    send({ type: 'chapter_failed', errorReason: (e as Error).message });
    send({ type: 'idle' });
    return res.end();
  }

  /* #3711 — the whole run is a registered `render` job: a folder move/delete is refused
     (409 book_busy) while it runs, and it holds no book-op. The book is resolved by the
     registration (under book-op), so `lease.bookDir` is its CURRENT folder; a delete
     that landed first is BOOK_GONE. Headers are already flushed, so a registration
     failure is the route's own terminal frame carrying the curated sentence. */
  let registered;
  try {
    registered = await runBookJob(bookId, 'render', async (lease) => {
  res.flushHeaders();
  const { bookDir, state } = lease;

  /* Cast must be confirmed for synthesis to know which voice each character
     speaks in. The frontend should gate the generate button on this, but
     we double-check server-side so a stale URL doesn't kick off a bad run. */
  const cast = await readJson<{ characters: CastCharacter[] }>(castJsonPath(bookDir));
  if (!cast?.characters?.length) {
    send({
      type: 'chapter_failed',
      errorReason: 'Cast not confirmed yet — open the cast view first.',
    });
    send({ type: 'idle' });
    return res.end();
  }

  /* Hydrate reused characters' bespoke voices from their source book before any
     routing/synth decision. A reused Qwen character carries only voiceId +
     matchedFrom on disk (the reuse write paths don't copy the engine/override),
     so without this `pickVoiceForEngine('qwen', …)` would resolve to '' and the
     chapter would fall back to Kokoro instead of the designed voice. Folding the
     source book's `ttsEngine` + `overrideTtsVoices` onto the character here means
     every downstream consumer (engine detection, synthesiseChapter routing,
     drift snapshots) sees the real designed voice. No-op for non-reused or
     already-designed characters. */
  /* #6243 — a slot that names a voice the row has no file for is left out, for this run only, so
     that the row is asked about below like any row without a voice. */
  cast.characters = await withoutDeadSlots(cast.characters);
  cast.characters = await hydrateCastReusedVoices(cast.characters);
  await markLinkedCloneSlots(cast.characters); // #5766

  /* fs-2 — never-cross-language enforcement (server-authoritative layer). For a
     non-English book, Kokoro (English-only) cannot speak the text, so EVERY
     character — including the narrator — must render in a designed Qwen voice.
     We force `ttsEngine = 'qwen'` here, AFTER hydration, so a stale/hand-edited
     cast.json or a reused English engine setting can't leak an English voice
     into a Russian book. Undesigned characters are then blocked (not silently
     downgraded to Kokoro) by `forbidKokoroFallback` at the synthesiseChapter
     call below. English books are untouched (byte-identical to pre-fs-2). */
  /* Task 6 (#2246) — an unset book language must not silently route as
     English. `requireBookStateLanguage` throws for it; generation's own SSE
     error frame (`chapter_failed`) surfaces the client-facing message. */
  let bookLanguage: string;
  try {
    bookLanguage = requireBookStateLanguage(state);
  } catch (e) {
    /* Task 3 (#2515) — classify this bail-out the way Task 2's other eight
       already are: always errorCode 'language-unset' + chapterId (so the
       frontend's language-guard detection can reach this path), then an idle
       tick before closing. F9: chapterId is always attached — either the sole
       requested chapter or the first chapter in the book for whole-book requests.
       G7: skip excluded chapters when picking the guard chapterId for whole-book
       requests, matching the exclusion-filtering logic used elsewhere in this
       route (e.g., targetChapters filter). P2: if all chapters are excluded,
       fall back to the first chapter's id anyway (even if excluded) to preserve
       F9's guarantee that chapterId is never omitted. */
    const guardChapterId = (requestedIds && requestedIds.length > 0)
      ? requestedIds[0]
      : (state.chapters.find((c) => !c.excluded)?.id ?? state.chapters[0]?.id);
    send({
      type: 'chapter_failed',
      errorReason: (e as Error).message,
      errorCode: 'language-unset',
      ...(guardChapterId != null ? { chapterId: guardChapterId } : {}),
    });
    send({ type: 'idle' });
    return res.end();
  }
  const nonEnglishBook = isNonEnglish(bookLanguage);
  const eligibleEngines = resolveEligibleEngines(bookLanguage, ALL_TTS_ENGINES);
  const coquiEligible = eligibleEngines.includes('coqui');
  /* #4587 — the cast the run needs re-force per pending entry: each character's `ttsEngine` from
     BEFORE the forcing below, its voices from AFTER the clearing (a cleared voice stays cleared). */
  let unforcedCast: CastCharacter[] = [];
  if (nonEnglishBook) {
    const originalEngineById = new Map(cast.characters.map((c) => [c.id, c.ttsEngine]));
    /* fs-60 — honor an already-eligible manual engine choice (e.g. a character
       explicitly cast on Coqui via the now-unlocked picker) instead of blindly
       overwriting it. Anything NOT already eligible (unset, or an engine this
       book's language can't use — e.g. Kokoro) still forces to Qwen exactly as
       before. */
    for (const c of cast.characters) {
      /* fs-38 Wave 3c — a coqui/qwen-cloned character riding the book default
         must retarget to whichever eligible clone-capable engine actually
         carries its cloned slot (preferring the current default `engine`
         when both qualify), NOT get force-moved to qwen where it has no
         voice at all. Falls back to the historical blind 'qwen' force for a
         non-cloned (or cloned-but-ineligible) character. */
      c.ttsEngine = nonEnglishEngineFor(c, eligibleEngines, engine);
    }
    /* fs-2 / fs-32c — force re-design on cross-language reuse. Shared with the
       splice re-record path: clears any designed Qwen voice whose baked
       manifest language ≠ the book's, so the forbidKokoroFallback gate blocks
       it as undesigned rather than reading wrong-language audio. */
    let sidecarLang: string;
    try {
      sidecarLang = sidecarLanguageName(bookLanguage);
    } catch (e) {
      send({ type: 'chapter_failed', errorReason: (e as Error).message });
      send({ type: 'idle' });
      return res.end();
    }
    const clearedVoices = await clearMismatchedDesignedVoices(
      cast.characters,
      sidecarLang,
      bookLanguage,
    );
    if (clearedVoices.length > 0) {
      const names = clearedVoices.map((c) => c.name).join(', ');
      send({
        type: 'warning',
        code: 'voice_language_mismatch',
        message:
          `${clearedVoices.length} designed voice(s) were cleared because they were designed for a ` +
          `different language than this book — re-design ${names} before generating.`,
      });
    }
    unforcedCast = cast.characters.map((c) => ({ ...c, ttsEngine: originalEngineById.get(c.id) }));
  }

  /* Per-character engine routing (plan 108). Engine is no longer one global
     choice: a character may carry its own `ttsEngine` (narrator on Kokoro, a
     bespoke character on Qwen, …). Build a per-engine provider cache — the
     default engine reuses the request's provider/modelKey — so
     `synthesiseChapter` routes each character to its own engine's provider
     without reconstructing it per group. Canonical engine→key mapping is the
     shared `canonicalModelKeyForEngine` (also drives the drift stamp). */
  const providerCache = new Map<TtsEngine, { provider: TtsProvider; modelKey: TtsModelKey }>();
  providerCache.set(engine, { provider, modelKey });
  const resolveForEngine = (e: TtsEngine): { provider: TtsProvider; modelKey: TtsModelKey } => {
    const cached = providerCache.get(e);
    if (cached) return cached;
    const mk = canonicalModelKeyForEngine(e, modelKey);
    const built = { provider: selectTtsProvider(mk), modelKey: mk };
    providerCache.set(e, built);
    return built;
  };

  /* Dual-model advisory (plan 108). If the cast mixes engines but the user
     hasn't opted into keeping both resident, warn that enabling dual-model
     mode avoids engine-swap latency. Advisory only — the run proceeds; the
     sidecar lazy-loads each engine on first use. */
  const requiredEngines = new Set(cast.characters.map((c) => resolveCharacterEngine(c, engine)));
  /* Qwen→Kokoro fallback gate. When the cast routes anyone to Qwen but Qwen
     isn't installed/loaded (last-known install-state), mark the engine
     unavailable so synthesiseChapter falls those characters back to Kokoro
     instead of hard-failing the chapter. (A character with a designed Qwen
     voice on a healthy Qwen engine is unaffected — that fallback only fires on
     an undesigned voice or an unavailable engine.) */
  const qwenInUse = requiredEngines.has('qwen');
  const qwenState = getLastKnownQwenInstallState();
  const qwenUnavailable = qwenInUse && qwenState !== 'ready' && qwenState !== 'loaded';
  /* (`usedQwenTiers`, the Qwen base tier(s) this run needs, is computed below,
     once `targetChapters` is known — see "Run needs".) */
  /* NEVER silently downgrade a Qwen book to Kokoro. When the whole cast's Qwen
     characters are about to render in the wrong engine (wrong voices) because
     Qwen reads unavailable, say so loudly — server log + a UI warning toast
     (surfaced by generation-stream-runner). The most common trigger is a stale
     sidecar whose /health predates qwen_install_state; deriveQwenInstallState
     (sidecar-health.ts) now blocks that specific cause, but a genuinely
     uninstalled / weights-missing / load-failed Qwen still lands here, and that
     downgrade must be visible, not silent. (Stale-build incident, 2026-05-29 —
     docs/features/archive/135-qwen-loud-fallback.md.) */
  if (qwenUnavailable && nonEnglishBook && !coquiEligible) {
    /* fs-2 — a non-English book with NO fallback engine (still-unsupported
       language) CANNOT proceed if Qwen is unavailable. Abort the whole run
       before any chapter renders rather than emitting cross-language garbage. */
    const message =
      `This ${bookLanguage} book requires Qwen, but Qwen is unavailable ` +
      `(install-state: ${qwenState}). This language has no fallback engine, ` +
      `so no chapter can be generated. Start/refresh the TTS sidecar and load ` +
      `Qwen, then regenerate.`;
    console.warn(`[generation] ${message}`);
    send({ type: 'chapter_failed', errorReason: message });
    send({ type: 'idle' });
    return res.end();
  }
  if (qwenUnavailable && nonEnglishBook && coquiEligible) {
    /* fs-60 — a Coqui-eligible non-English book (en/ru/es/fr/de, plus zh/ja
       since fs-59 W4b) has a real fallback: don't abort the whole run, let
       every Qwen-routed character
       fall back to Coqui per-chapter (Task 6's applyQwenFallback branch). */
    const message =
      `Qwen is unavailable (install-state: ${qwenState}), so every Qwen character ` +
      `will render in Coqui — a fallback voice, NOT the designed Qwen voice. ` +
      `Check the TTS sidecar, then regenerate affected chapters.`;
    console.warn(`[generation] ${message}`);
    send({
      type: 'warning',
      code: 'qwen_unavailable_coqui_fallback',
      message,
      qwenInstallState: qwenState,
    });
  }
  if (qwenUnavailable && !nonEnglishBook) {
    /* fs-60 — this Kokoro-fallback warning only applies to English books: a
       non-English book's own qwenUnavailable branches above (the FATAL abort
       or the Coqui-fallback warning) already cover it, and forbidKokoroFallback
       makes an actual Kokoro fallback impossible there regardless of Qwen
       availability, so this message would otherwise be actively wrong once the
       Coqui-eligible branch stopped returning early. Previously unreachable for
       non-English books anyway (the old code always aborted before this point),
       so this guard is a no-op for every pre-existing (English-book) case. */
    const message =
      `Qwen is unavailable (install-state: ${qwenState}), so every Qwen character ` +
      `will render in Kokoro — generic fallback voices, NOT the designed Qwen ` +
      `voices. Check the TTS sidecar (a stale or unloaded sidecar is the usual ` +
      `cause), then regenerate affected chapters.`;
    console.warn(`[generation] ${message}`);
    send({
      type: 'warning',
      code: 'qwen_unavailable_kokoro_fallback',
      message,
      qwenInstallState: qwenState,
    });
  }
  if (requiredEngines.size > 1 && !getCachedUserSettings().dualModelEnabled) {
    const list = [...requiredEngines].sort().join(' + ');
    const message =
      `This book mixes TTS engines (${list}) but dual-model mode is off. Generation ` +
      `will still run, but turning on "Keep both voice engines loaded" in ` +
      `Admin → Model Manager → Voice engine avoids engine-swap latency.`;
    console.warn(`[generation] ${message}`);
    send({
      type: 'warning',
      code: 'dual_model_off_multi_engine',
      message,
      engines: [...requiredEngines].sort(),
    });
  }

  /* Plan 80 — manuscript-edits.json is the canonical post-analysis sentence
     list: it carries every per-sentence characterId reassignment the user
     has made in the manuscript view, every split-offspring sentence (ids
     above the analyzer's max), and every cross-chapter remap from
     merge/split/reorder. The analysis cache is the analyzer's frozen
     output — it lags any edit the user has made. When edits exist they
     always win, so we rebuild the cache from edits before synth.
     Subsumes the post-merge auto-heal path from plan 70c (that path was
     a strict subset: "cache empty AND edits exist") and additionally
     covers the regenerate-after-speaker-edit case that 70c missed. */
  const editsPath = manuscriptEditsJsonPath(bookDir);
  const editsSnapshot = await readJson<{ sentences?: unknown[] }>(editsPath);
  const hasEdits = Array.isArray(editsSnapshot?.sentences) && editsSnapshot.sentences.length > 0;
  if (hasEdits) {
    /* Plan 287 — overlay: keeps a `[]` take and an excluded chapter's take.
       Plan 290 — skipped while the edits predate the chapter list. */
    await refreshCacheFromEdits(state, editsPath, {
      excludedChapterIds: state.chapters.filter((c) => c.excluded).map((c) => c.id),
    }).catch((e) => {
      console.error('[generation] rebuild cache from edits failed', e);
    });
  }
  const analysis = await loadAnalysisCache(state.manuscriptId);
  /* #5319 — owner decision: a chapter the user emptied in the manuscript editor has no
     cache key, and is complete with no audio like a no-text chapter (#3507). A mark
     that cannot be read is treated as none, so the chapter fails visibly instead.
     Before Confirm the mark does not speak: the chapter is re-attributed. */
  const emptiedIds = await honouredEmptiedChapterIds(state, analysis, bookDir, (e) =>
    console.error('[generation] read of the emptied-chapter mark failed', e),
  );
  const isNoText = (chapterId: number): boolean =>
    emptiedIds.has(chapterId) || isNoTextChapter(analysis, chapterId);
  if (!analysis.chapters || Object.keys(analysis.chapters).length === 0) {
    send({
      type: 'chapter_failed',
      errorReason: 'No analysed sentences cached for this book. Re-run analysis first.',
    });
    send({ type: 'idle' });
    return res.end();
  }

  const audioRoot = audioDir(bookDir);
  await mkdir(audioRoot, { recursive: true });

  /* Decide which chapters to (re)generate. Default: every chapter that does
     not already have an audio file on disk. `force` overrides existence.
     Excluded chapters (front/back-matter the user opted out of narrating)
     are always skipped — even an explicit requestedIds=[...] that lists an
     excluded chapter is filtered out, since generating audio for an
     excluded chapter would silently undo the user's choice.

     Computed BEFORE the catch-up replay so the replay can skip in-scope
     chapters (see comment on the replay loop). */
  const targetChapters = state.chapters.filter((c) => {
    if (c.excluded) return false;
    if (requestedIds && !requestedIds.includes(c.id)) return false;
    if (force) return true;
    return !chapterAudioExists(audioRoot, c.slug);
  });
  const targetIdSet = new Set(targetChapters.map((c) => c.id));

  /* Run needs (#1393, plan 293 §2.2): the Qwen base tier(s) this run will
     actually use — the speakers of the chapters still to render (this POST's
     targets plus this book's pending queue entries), with the render's Kokoro
     fallback taken into account (`computeRunQwenNeeds`). A tier only a finished
     chapter, a silent cast member or a Kokoro-fallback character used is NOT
     kept, so a stray same-tier base can be evicted. A run that needs no tier
     does not reconcile at all (D3). On a non-English book each stamped pending
     entry is evaluated at its own engine, and an unknown one (unstamped, or
     stamped with an ineligible engine) keeps the full cast's tiers, whoever
     speaks; an ineligible-stamped one also keeps the full cast as its own POST
     forces it, at its stamp's Qwen key, so it never keeps less than it renders
     at (#4587).

     Read for BOTH the run-start VRAM reconcile and `usesQuality17` (the render
     lease). The post-score reconcile passes this as `keep` too, but re-reads the
     needs when it runs (`recomputeKeep`, #4560).

     Fall-back: if the queue file cannot be read (a MISSING file is an empty
     queue, i.e. no pending entries; only a corrupt / unreadable file throws) or
     the helper throws, keep the full cast's tiers exactly as before — an
     unknown must never narrow the keep.

     Accepted residuals (plan 293): the Qwen 0.6B pre-pass re-derive (§3.5) and
     the gap between one chapter finishing and the next being queued (D2) can
     still cost a reload. The same-book job union is below (#4557). */
  const fullCastQwenTiers = () =>
    computeUsedQwenTiers(cast.characters, engine, resolveForEngine('qwen').modelKey);
  /* #4587 — fed to both needs reads (run start and post-score); absent for an English book. */
  const nonEnglishNeeds: RunQwenNeedsInput['nonEnglish'] = nonEnglishBook
    ? { eligibleEngines, unforcedCast, fullCastKeep: fullCastQwenTiers() }
    : undefined;
  /* This run's own needs (#4556). `usedQwenTiers` below widens it to K(book). */
  let runNeeds: { keep06: boolean; keep17: boolean } = { keep06: false, keep17: false };
  let postScoreCastIdHistory: RunQwenNeedsInput['castIdHistory'];
  if (qwenInUse) {
    try {
      const queueEntries = (await readQueueFile(queueJsonPath())).entries;
      postScoreCastIdHistory = await loadRunNeedsCastIdHistory(bookDir);
      runNeeds = computeRunQwenNeeds({
        bookId,
        targetChapterIds: targetChapters.map((c) => c.id),
        ownQueueEntryId: queueEntryId,
        queueEntries,
        analysisChapters: analysis.chapters,
        cast: cast.characters,
        castIdHistory: postScoreCastIdHistory,
        defaultEngine: engine,
        requestQwenModelKey: resolveForEngine('qwen').modelKey,
        qwenUnavailable,
        ...(nonEnglishNeeds ? { nonEnglish: nonEnglishNeeds } : {}),
      });
    } catch (e) {
      console.warn(
        '[generation] run-needs tier computation failed; keeping the full cast tiers:',
        (e as Error).message,
      );
      runNeeds = fullCastQwenTiers();
    }
  }
  /* #4557 — K(book) = runNeeds ∪ the tierNeeds of this book's registered, NON-aborted
     jobs. Unknown terms fall back to the full cast (today's behaviour): a same-book
     job that declared no `tierNeeds`, or this book's own score pass in flight (its
     audition renders on tiers of RENDERED chapters, which runNeeds excludes). The
     union is correct whether or not this run's own job is already registered. */
  const bookTierKeep = (): { keep06: boolean; keep17: boolean } =>
    sameBookTierUnion(bookId, runNeeds, fullCastQwenTiers(), true);
  let usedQwenTiers = runNeeds;
  if (qwenInUse) usedQwenTiers = bookTierKeep();

  /* srv-28 — pre-flight disk-space guard. Estimate this run's footprint
     (target chapters × AVG_CHAPTER_BYTES) and compare against the free space on
     the audio volume. Default mode WARN rides the existing toast path; BLOCK
     short-circuits with a disk-full failure before any chapter renders; OFF
     skips. Best-effort: a probe failure (statfs throw) never blocks the run. */
  const diskMode = diskGuardMode();
  if (diskMode !== 'off' && targetChapters.length > 0) {
    try {
      const verdict = await evaluateDiskGuard(
        audioRoot,
        {
          estimatedBytes: targetChapters.length * AVG_CHAPTER_BYTES,
          basis: 'generation',
          chapters: targetChapters.length,
        },
        { mode: diskMode },
      );
      if (verdict.status === 'warn') {
        send({ type: 'warning', code: 'disk_low', message: verdict.message });
      } else if (verdict.status === 'block') {
        /* Mirror the pre-flight guard short-circuit shape (a chapter_failed +
           res.end). Carry the fs-19 disk-full code + remediation so the
           frontend renders the same "what to do" line a mid-run ENOSPC would. */
        send({
          type: 'chapter_failed',
          errorReason: verdict.message,
          errorCode: 'disk-full',
          remediation:
            'Free up disk space on the workspace volume (delete old exports, or move the ' +
            'workspace to a larger drive), then start the run again.',
        });
        send({ type: 'idle' });
        return res.end();
      }
    } catch (e) {
      console.warn('[generation] disk guard probe failed (continuing):', (e as Error).message);
    }
  }

  /* srv-16 — if this queue-driven POST's sole target chapter already has audio
     on disk (rendered before a crash/restart, so it's excluded from
     targetChapters and nothing will render), no chapter_complete fires to drive
     Hook 1 — so complete its queue entry here. Without this, a re-dispatched
     entry for an already-finished chapter loops in_progress->queued forever
     across boots. Guarded to a single-chapter, non-force queue POST whose
     target is already-on-disk. */
  if (queueEntryId != null && !force && requestedIds && requestedIds.length === 1) {
    const onlyId = requestedIds[0];
    const ch = state.chapters.find((c) => c.id === onlyId);
    if (ch && !ch.excluded && !targetIdSet.has(onlyId) && chapterAudioExists(audioRoot, ch.slug)) {
      void markQueueEntryDoneOnDisk(queueEntryId, onlyId);
    }
  }

  /* Plan 102 — emit `resume_from` as the FIRST event on every new subscriber
     (cold connect AND post-reconnect after `tsx watch` restart or production
     server bounce). Carries the snapshot of already-completed chapter ids in
     this book so the frontend dispatcher can dedupe the upcoming
     chapter_complete catch-up replay. When the POST carries a queueEntryId
     (queue-driven dispatch), it rides along so the frontend can correlate
     this resume back to the right queue row. For a subscribe-to-existing
     POST (browser reload mid-run), the existing job's queueEntryId wins —
     the in-flight job's id is what represents reality. Always emitted, even
     for back-compat callers without a queueEntryId, so the frontend has a
     single canonical signal to gate the rest of its catch-up handling. */
  /* For the resume_from queueEntryId: when an in-flight job already exists for
     this book, its id represents reality. With per-chapter jobs there can be
     several; the targeted chapter's job wins when this POST names one,
     otherwise any of the book's jobs is as good a correlation anchor as
     another (a bare resume re-subscribes to all of them anyway). */
  const bookJobs = inFlightByBook.get(bookId);
  const targetedChapterId = requestedIds && requestedIds.length === 1 ? requestedIds[0] : null;
  const existingForResume =
    (targetedChapterId != null
      ? inFlightByChapter.get(chapterKey(bookId, targetedChapterId))
      : undefined) ?? (bookJobs ? [...bookJobs][0] : undefined);
  const effectiveQueueEntryId = existingForResume?.queueEntryId ?? queueEntryId;
  const onDiskCompleted = state.chapters
    .filter((c) => !c.excluded && !targetIdSet.has(c.id) && chapterAudioExists(audioRoot, c.slug))
    .map((c) => c.id);
  send({
    type: 'resume_from',
    ...(effectiveQueueEntryId ? { queueEntryId: effectiveQueueEntryId } : {}),
    resumeFromCompletedChapterIds: onDiskCompleted,
  });

  /* Catch-up replay: emit a chapter_complete for every chapter already on
     disk so a reconnecting client (post-pause, page refresh, etc.) snaps to
     the latest state without needing a separate GET. Cheap — one tick per
     done chapter. We do this BEFORE deciding the queue so the client sees
     state even when nothing new is queued.

     Excluded chapters are skipped — even if stale audio is still on disk
     from before they were excluded, we don't want to tell the frontend
     the chapter is "complete" when the user opted out of narrating it.

     In-scope chapters (force-regen targets whose audio still exists on
     disk because the synthesis loop hasn't overwritten it yet) are also
     skipped — emitting chapter_complete here would race the live run and
     snap the chapter's UI back to "Done" before the synthesis loop's
     first progress tick lands, freezing the row at the stale duration
     and making the regen look like a no-op. (Repro that prompted this
     guard: screenshot 2026-05-21 174722.) */
  for (const ch of state.chapters) {
    if (ch.excluded) continue;
    if (targetIdSet.has(ch.id)) continue;
    if (chapterAudioExists(audioRoot, ch.slug)) {
      const cachedSentences = analysis.chapters[ch.id] ?? [];
      send({
        type: 'chapter_complete',
        chapterId: ch.id,
        characterId: null,
        progress: 1,
        currentLine: cachedSentences.length,
        totalLines: cachedSentences.length,
        /* Replay the engine stamp so a reconnecting client gets drift
           signal without a separate state hydrate. State.chapters here
           was already lazy-backfilled by findBookByBookId for legacy
           audio. */
        ...(ch.audioModelKey ? { audioModelKey: ch.audioModelKey as TtsModelKey } : {}),
      });
    }
  }

  if (targetChapters.length === 0) {
    send({ type: 'idle' });
    return res.end();
  }

  /* This POST's chapter identity. Under the queue-sole-concurrency model the
     dispatcher fires one chapter per POST (chapterIds:[id], force:true), so a
     single target = the job's chapter. A no-ids / multi-id caller is the
     back-compat path: one job keyed `${bookId}::*` walks all targets
     sequentially (no within-book pool). */
  const jobChapterId: number | null = targetChapters.length === 1 ? targetChapters[0].id : null;
  const key = chapterKey(bookId, jobChapterId);

  /* Two dispatch modes for this POST:
       - "Subscribe": no chapterIds + no force (a bare resume / browser
         reload). The connection joins EVERY in-flight job for this book's
         subscriber set; no loop is re-entered and nothing is aborted. The
         catch-up replay above has already snapped this client to the current
         on-disk state; subsequent broadcast ticks bring the rest. This is
         where browser-reload survival lives — a page-reload's bare POST lands
         here and the original run(s) keep generating untouched.
       - "Start / displace": chapterIds + force (regen) OR no existing job
         for THIS chapter. We abort only the SAME chapter's prior job (regen
         of chapter X wants a fresh run with the new spec; a sibling chapter Y
         of the same book is never touched). The loop runs in this request's
         lexical scope.
     Pause used to piggyback on SSE close; it doesn't any more — see the
     dedicated POST /pause endpoint below. SSE close ONLY unsubscribes
     this observer now; the job carries on for other observers (or for
     no observers at all). */
  const isDisplacing = (requestedIds !== null && requestedIds.length > 0) || force;
  if (!isDisplacing) {
    /* Bare resume — subscribe to every live job for this book (there may be
       several concurrent chapters) and replay each one's last tick so a
       post-reload UI flips each in-flight chapter out of "queued" without
       waiting for the next group boundary. Never abort. */
    const liveJobs = [...(inFlightByBook.get(bookId) ?? [])].filter(
      (j) => !j.controller.signal.aborted,
    );
    if (liveJobs.length > 0) {
      for (const existing of liveJobs) {
        const subscriber: Subscriber = { send, res };
        existing.subscribers.add(subscriber);
        req.on('close', () => existing.subscribers.delete(subscriber));
        if (existing.lastProgressTick) {
          send({ type: 'progress', ...existing.lastProgressTick });
        } else if (existing.currentChapterId != null) {
          /* Sub-second window where the loop just entered a chapter but hasn't
             emitted a group-boundary tick yet. Send a minimal in-progress
             marker so the row still flips out of "queued". */
          send({
            type: 'progress',
            chapterId: existing.currentChapterId,
            characterId: null,
            progress: 0.01,
            currentLine: 0,
            totalLines: 0,
          });
        }
      }
      /* Keep `res` open. Each subscribed job ends this response via
         endAllSubscribers() when it drains or is paused; the FIRST job to
         finish closes the socket, which is fine — the catch-up replay + the
         remaining jobs' broadcasts already reached this client. */
      return;
    }
    /* No live job for this book — fall through to start a fresh run. */
  }

  /* Displace ONLY this chapter's prior job (or the back-compat `*` job). A
     forced request for chapter X must not abort sibling chapter Y. */
  const existing = inFlightByChapter.get(key);
  if (existing) existing.controller.abort();
  const controller = new AbortController();
  /* Bug E — seed run-level aggregates from disk state. runTotal = all
     non-excluded chapters; runDoneBase = non-excluded chapters that aren't
     in this run's scope AND are already done: audio exists on disk, or
     (#3507) there is no narratable text, so no audio will ever exist
     (force-regen of a chapter drops it from "done base" because it's about
     to be overwritten — done count rebounds via completedThisRun as it
     finishes). */
  const nonExcluded = state.chapters.filter((c) => !c.excluded);
  const runDoneBase = nonExcluded.filter(
    (c) =>
      !targetIdSet.has(c.id) &&
      (chapterAudioExists(audioRoot, c.slug) || isNoText(c.id)),
  ).length;
  const job: RunningJob = {
    controller,
    subscribers: new Set([{ send, res }]),
    bookId,
    chapterId: jobChapterId,
    queueEntryId,
    fallbackConfirmed,
    review,
    currentChapterId: null,
    lastProgressTick: null,
    runTotal: nonExcluded.length,
    runDoneBase,
    completedThisRun: new Set(),
    runInProgress: new Set(),
    hadSibling: false,
    usesQuality17: usedQwenTiers.keep17,
    tierNeeds: runNeeds,
    children: [],
  };
  /* #1393 — read BEFORE registerJob: once registered, `isAnyGenerationActive()` counts this
     run's own job. The run-start reconcile (just before the chapter loop) reuses this value. */
  const anotherGenerationActiveAtStart = isAnyGenerationActive();
  registerJob(key, job);
  startingQueueEntries.delete(res);
  /* #3711 — from here on the job can own children, so the wait for them lives in the
     `finally` that closes this `try` (an early return above has no job to drain). */
  try {

  /* SSE close on the starter connection is just an unsubscribe — the job
     keeps running for any other observers. If the starter was the only
     subscriber, the loop generates audio to disk silently; the next
     subscriber to attach picks up via the catch-up replay. */
  /* `res.on('close')` (not `req`) is the reliable client-gone signal: once
     express.json() has consumed the request body the `req` stream is already
     ended, so `req.on('close')` can miss a mid-stream disconnect. The response
     stays open for the SSE, so its `close` is what actually fires when the
     socket tears down. */
  res.on('close', () => {
    for (const sub of job.subscribers) {
      if (sub.res === res) {
        job.subscribers.delete(sub);
        break;
      }
    }

    /* srv-12 — orphan recovery. On success the frontend POSTs /complete BEFORE
       the SSE closes, so the entry is already done-pruned (or marked failed) by
       now. An entry STILL `in_progress` at last-subscriber-close is therefore
       abnormal: the watcher vanished mid-run (tab closed / network drop) with no
       one to drive the chapter to /complete. Reset it `in_progress`→`queued` so
       the dispatcher re-claims it on the next boot/snapshot, and abort the
       now-unwatched synthesis to free the GPU.

       Gated three ways so we only touch genuine orphans:
         - `job.subscribers.size === 0` — this was the LAST subscriber.
         - `job.queueEntryId` is set — a queue-driven run (not a legacy caller).
         - the job is still REGISTERED (`inFlightByChapter.get(key) === job`) —
           i.e. the loop hasn't reached deregisterJob, so the run hasn't drained
           normally. A completed/displaced job is already deregistered, so we
           skip it and never resurrect a done entry.
       `resetEntryToQueued` is itself a no-op for a missing / non-in_progress id,
       so a race against the frontend-owned lifecycle can't flip a done/failed
       entry back to queued. */
    if (
      job.subscribers.size === 0 &&
      job.queueEntryId != null &&
      inFlightByChapter.get(key) === job
    ) {
      const orphanEntryId = job.queueEntryId;
      /* srv-16 — through the shared serializer so this reset can't race a
         concurrent per-chapter completion (read-modify-write on one file). */
      void serializeQueueMutation(async () => {
        try {
          const before = await readQueueFile(queueJsonPath());
          const after = resetEntryToQueued(before, orphanEntryId);
          if (after !== before) await writeQueueFile(queueJsonPath(), after);
        } catch (err) {
          console.warn(
            `[generation] orphan-recovery: failed to reset queue entry ${orphanEntryId} to queued: ${
              (err as Error).message
            }`,
          );
        }
      });
      if (!job.controller.signal.aborted) job.controller.abort();
    }
  });

  /* Cascade detector — if the same non-fatal reason fails two chapters in
     a row (only reachable on the back-compat `*` job that walks multiple
     chapters sequentially), the failure is deterministic (e.g. sidecar
     mis-routing every character to an invalid speaker_id). Escalate to fatal
     on the second hit so the user gets one clean banner instead of a long
     stream of identical chapter_failed ticks. See screenshot 2026-05-13
     181647 for the cascade we're killing. Under the queue-sole-concurrency
     model each dispatcher POST carries exactly one chapter, so the cascade
     within a single job never spans chapters — cross-chapter escalation now
     lives at the queue layer (out of scope; each chapter fails
     independently). */
  const cascade = newCascadeState();

  /* Fatal escalation flag — only meaningful on the back-compat sequential
     loop, where it stops the loop from picking up a fresh chapter after the
     cascade fired. */
  let cascadeFatal = false;

  /* Process a single chapter end-to-end. Each job's loop runs exactly one of
     these (the common single-chapter case) or walks the back-compat target
     list sequentially. The job's own `synthesiseChapter` call carries its own
     `onGroupStart` heartbeat; `controller.signal` threads through so pause or
     same-chapter regen displacement aborts this chapter's in-flight synth. */
  const processOneChapter = async (chapter: (typeof targetChapters)[number]): Promise<void> => {
    if (controller.signal.aborted) return;
    if (cascadeFatal) return;

    /* fs-26 / #4320 (OD2) — starting a chapter displaces any in-flight splice or
       QA repair of THAT chapter, so the two never race on its take. Per chapter,
       not once per job: a multi-chapter render leaves a later chapter's splice
       running until it gets there. */
    abortInFlightSplice(bookId, chapter.id);

    /* Pin this chapter as in-flight on the job so the subscribe-side
       catch-up replay has something to emit for a post-reload client.
       Cleared on chapter_complete / chapter_failed / abort. */
    job.currentChapterId = chapter.id;
    job.lastProgressTick = null;
    job.runInProgress.add(chapter.id);

    const sentences = analysis.chapters[chapter.id] ?? [];
    if (sentences.length === 0) {
      /* Bug E: drop from in-flight before continuing so the aggregate
         stays accurate when the next chapter is added. */
      job.runInProgress.delete(chapter.id);
      /* #3507 — no narratable text: nothing to render, so skip the chapter and
         count it complete. Nothing is persisted; the predicate is re-derived
         from the analysis cache on every run. */
      if (isNoText(chapter.id)) {
        if (job.currentChapterId === chapter.id) {
          job.currentChapterId = null;
          job.lastProgressTick = null;
        }
        job.completedThisRun.add(chapter.id);
        console.info(
          `[generation] chapter ${chapter.id} "${chapter.title ?? ''}" has no narratable text: ` +
            'skipped, counted complete',
        );
        broadcast(job, {
          type: 'chapter_complete',
          chapterId: chapter.id,
          characterId: null,
          progress: 1,
          currentLine: 0,
          totalLines: 0,
          skippedNoText: true,
        });
        return;
      }
      /* Plan 287 decision C — say why the chapter produced no audio. A `[]` take
         that reaches here has a failure record: attribution ran and found no
         lines. No own key at all is the incomplete-cache case, except (#5197,
         owner decision) when the record says the analysis was ungrounded: then
         name that cause and what to do about it. */
      const ungrounded =
        !Object.hasOwn(analysis.chapters, chapter.id) &&
        analysis.failedChapterErrors?.[String(chapter.id)]?.code === 'attribution-ungrounded';
      broadcast(job, {
        type: 'chapter_failed',
        chapterId: chapter.id,
        errorReason: ungrounded
          ? "This chapter's analysis was not saved because the model returned text that is not in the chapter. Re-analyse it, or exclude it."
          : Object.hasOwn(analysis.chapters, chapter.id)
            ? 'Speaker attribution found no lines in this chapter. Re-analyse it, or exclude it.'
            : 'No sentences available for this chapter — analysis cache is incomplete.',
      });
      return;
    }

    /* fs-58 Unit B — all-excluded guard. If every sentence is flagged
       excludeFromSynthesis, synthesiseChapter would receive an empty group
       list and produce a 0-byte "complete". Fail early with a distinct reason
       instead so the user knows what happened. */
    const keptCount = sentences.filter((s) => !s.excludeFromSynthesis).length;
    if (keptCount === 0) {
      job.runInProgress.delete(chapter.id);
      broadcast(job, {
        type: 'chapter_failed',
        chapterId: chapter.id,
        errorReason: 'All content in this chapter is flagged non-story — nothing to synthesise.',
      });
      return;
    }

    /* Loud-fallback gate. Before emitting any progress, check whether this
       chapter would SILENTLY render an undesigned Qwen voice in Kokoro. If so,
       park the entry on `awaiting_confirm` and release this worker (without
       failing the chapter) so the user can confirm (render anyway) or skip —
       other chapters keep flowing. Scope: queue-driven runs only (there's a row
       to flip), Qwen healthy (the qwenUnavailable all-cast case has its own
       loud warning above), and not already confirmed for this entry. */
    if (qwenInUse && !qwenUnavailable && job.queueEntryId != null && !job.fallbackConfirmed) {
      const speakingIds = new Set(sentences.map((s) => s.characterId));
      const speakers = cast.characters.filter((c) => speakingIds.has(c.id));
      const fallbackSet = computeQwenKokoroFallbackSet(speakers, engine);
      if (fallbackSet.length > 0) {
        /* #1263, narrowed by fs-60 (#1005) — a non-English book always has a
           real fallback here: synthesiseChapter's forbidKokoroFallback +
           coquiEligible ⇒ Task 6's applyQwenFallback substitutes Coqui per
           character, and every book language this app will let a user pick
           is validated (registry `supported:true`), which the
           engine-language-coverage guard (#3059,
           server/src/tts/engine-language-coverage.guard.test.ts) keeps
           coupled to Coqui coverage. So every non-English book falls through
           to the same park-and-confirm path English/Kokoro books use below —
           otherwise "Proceed anyway" in the voice-readiness gate would
           promise a Coqui fallback this gate never let the render reach.
           Before fs-60, EVERY non-English book hard-failed here regardless of
           `coquiEligible`, silently defeating fs-60's whole acceptance
           criterion on the one path (queue-driven "Generate this chapter")
           real users take. A surviving `nonEnglishBook && !coquiEligible`
           hard-fail arm was removed by #3059 as provably unreachable — see
           that issue for the removal rationale and the guard that keeps it
           true. */
        /* Flip in_progress → awaiting_confirm FIRST (serialised, so the srv-12
           res-close orphan-reset + srv-16 done-flip see a non-in_progress entry
           and no-op), then broadcast + return without rendering. */
        await markQueueEntryAwaitingConfirmOnDisk(job.queueEntryId, fallbackSet);
        job.runInProgress.delete(chapter.id);
        job.currentChapterId = null;
        broadcast(job, {
          type: 'chapter_awaiting_fallback_confirm',
          chapterId: chapter.id,
          fallbackCharacters: fallbackSet,
        });
        return;
      }
    }

    const totalLines = sentences.length;
    /* srv-27 — expected audio length for the post-synthesis QA gate. A per-script
       narration rate (~14 chars/s Latin, ~5 chars/s CJK — see expected-speech.ts,
       shared with the per-segment QA, #5578); used only as a coarse band
       (0.5×–2.5×) to flag truncated / runaway renders, so the exact constants
       aren't load-bearing. */
    const totalExpectedSec = sentences.reduce((sum, s) => sum + expectedSpeechSec(s.text ?? ''), 0);
    const expectedSec = totalExpectedSec > 0 ? totalExpectedSec : null;

    /* Per-chapter no-progress watchdog (2026-06-02 the drowning bell ch52). A
       chapter-scoped controller chained to the job controller: a pause /
       displacement abort still propagates, but the watchdog can also abort
       JUST this chapter without touching sibling work. `bumpProgress` is called
       on every real forward step (group/batch completion + each assembly
       milestone); if none lands within `noProgressMs`, `stallGuard` rejects with
       a ChapterStallError. We Promise.race the body against `stallGuard` so even
       a synchronously-hung await (e.g. a wedged ffmpeg in assembly that ignores
       the abort) is escaped — aborting `chapterCtrl` is best-effort cancellation
       on top. */
    const chapterCtrl = new AbortController();
    const onParentAbort = () => chapterCtrl.abort();
    if (controller.signal.aborted) chapterCtrl.abort();
    else controller.signal.addEventListener('abort', onParentAbort, { once: true });
    let lastProgressAt = Date.now();
    /* Asserted, not annotated: the later phases are assigned inside `renderBody`,
       which the failure path's comparisons cannot see through. */
    let stallPhase = 'synthesis' as StallPhase;
    /* True while the commit's book-op span is open: the watchdog defers its abort
       until the span exits, so a fully staged take is never abandoned for being
       slow (#4320, E2). Only the span's own work bounds that wait. */
    let committing = false;
    const bumpProgress = () => {
      lastProgressAt = Date.now();
    };
    const noProgressMs = chapterNoProgressMs();
    let watchdogFired = false;
    const commitAttempt: RenderAttempt = { committed: 'no', followUp: () => {} };
    let stallTimer: ReturnType<typeof setInterval> | null = null;
    let rejectStall: ((e: unknown) => void) | null = null;
    const stallGuard =
      noProgressMs > 0
        ? new Promise<never>((_, reject) => {
            rejectStall = reject;
          })
        : null;

    /* Wraps ensureSidecarEngineReady at the two primary preload sites so a
       GpuBusyError (analysis in progress on a constrained card) surfaces as a
       user-facing "Generation paused" message rather than an unhandled throw. */
    async function ensureReadyOrPause(eng: TtsEngine, sig: AbortSignal | undefined): Promise<void> {
      try {
        await ensureSidecarEngineReady(eng, sig);
      } catch (e) {
        const { GpuBusyError } = await import('../gpu/gpu-load.js');
        if (e instanceof GpuBusyError) {
          throw new Error(`Generation paused: ${(e as Error).message}`); // user-facing pause, NOT a breaker-tripping crash
        }
        throw e;
      }
    }

    try {
      /* #4320 (R3-1, R5-4) — before any synthesis: replay the chapter's journals
         and read the live take's id for the commit. Before the watchdog starts: a
         wait here is not a synthesis stall. */
      const start = await openChapterStartSpan({
        bookId,
        bookDir,
        slug: chapter.slug,
        signal: chapterCtrl.signal,
        sleep: commitRetrySleep,
      });
      if (!start.ready) {
        if (!('skipped' in start)) throw new TakeNotCommittedError(start.errorReason, start.code);
        /* #4324 (E17, R11-4) — the replay excluded the chapter after it was
           selected. As for one excluded at selection: no frame, no queue-entry
           mark, no attempted marker or scoring, and not a failure. */
        job.runInProgress.delete(chapter.id);
        job.currentChapterId = null;
        console.info(
          `[generation] chapter ${chapter.id} "${chapter.title ?? ''}" is excluded after the ` +
            'chapter-start replay: skipped',
        );
        return;
      }
      bumpProgress();
      /* The first frame of the chapter, only once it is known to render. */
      const initialTick = {
        chapterId: chapter.id,
        characterId: null,
        progress: 0.01,
        currentLine: 0,
        totalLines,
      };
      job.lastProgressTick = initialTick;
      broadcast(job, { type: 'progress', ...initialTick });

      const renderBody = async (chapterSignal: AbortSignal): Promise<void> => {
      /* Build the spoken chapter-title phrase from chapter.id + chapter.title.
         Returns null only when both inputs are unusable (defensive — every
         confirmed chapter has at least an id), in which case `?? undefined`
         lets `synthesiseChapter` skip the title beat the same way it does
         for callers that haven't opted in. */
      const chapterTitleNarration =
        buildChapterTitleNarration({ id: chapter.id, title: chapter.title }) ?? undefined;
      /* Preload gate: confirm the engine's sidecar model is resident BEFORE any
         synth leaves, so a cold start pauses here instead of N queue workers
         racing the lazy load. Idempotent + best-effort (the sidecar
         `_base_load_lock` is the correctness guarantee; this is the explicit
         "wait until ready" on top). Honours the run abort. */
      await ensureReadyOrPause(engine, chapterSignal);
      /* #4995 — a CHECK-ONLY outside-usage probe for the Qwen tier this render uses, because
         /synthesize-batch's admission never asks that question and the gate above never loads.
         It loads and evicts nothing of the sidecar's: the model still loads lazily as before. Never fails or
         changes the render (it logs and carries on); only a Pause/cancel propagates. */
      if (qwenInUse && !qwenUnavailable) {
        const preflightModel = qwenPreflightModel(usedQwenTiers, resolveForEngine('qwen').modelKey);
        if (preflightModel) await preflightQwenLoad(preflightModel, chapterSignal);
      }
      /* Warm Kokoro ONLY when this chapter will actually render a Qwen→Kokoro
         fallback — either the whole-cast `qwenUnavailable` case, or a confirmed
         per-character undesigned-voice fallback (an unconfirmed one parked the
         chapter above and never reaches here). A fully-designed, healthy all-Qwen
         book never loads Kokoro now — previously `if (qwenInUse)` warmed it
         unconditionally, wasting ~1 GB of VRAM and oversubscribing an 8 GB card.
         Kokoro is intentionally NOT eager-loaded at boot when Qwen is default. */
      const willFallBackToKokoro =
        qwenUnavailable ||
        (qwenInUse &&
          computeQwenKokoroFallbackSet(
            cast.characters.filter((c) =>
              new Set(sentences.map((s) => s.characterId)).has(c.id),
            ),
            engine,
          ).length > 0);
      if (willFallBackToKokoro) {
        await ensureReadyOrPause('kokoro', chapterSignal);
      }
      /* Wall around the synth phase only (all TTS — title beat + body groups;
         encode/disk happens after and is excluded) — drives the RTF rollup +
         the dev top-bar throughput pill. */
      const synthStartMs = Date.now();
      /* srv-17c recovery is now IN-LOOP (C1, Wave 3): synthesiseChapter recovers
         a mid-render recycle from the failed synth site via the `onRecoverRecycle`
         hook below (riding out the respawn on the readiness gate) WITHOUT
         re-rendering completed groups. See the hook + MAX_RECYCLE_RECOVERIES. */
      /* srv-31 — surface the ASR content-QA pass as a "verifying" phase. Fired
         per sampled group (onProgress) AND per drift re-record (onRerecord);
         both bump the no-progress watchdog and broadcast a chapter_verifying
         tick. Carrying counters at totalLines keeps the row near 99 % without
         resetting ch.phase (a `progress` tick would flip it back to null). */
      const emitVerifying = () => {
        bumpProgress();
        broadcast(job, {
          type: 'chapter_verifying',
          chapterId: chapter.id,
          characterId: null,
          progress: 0.99,
          currentLine: totalLines,
          totalLines,
        });
      };
      /* #1813 — the cloned/designed voice resolver pre-pass (clone-voice-
         resolver.ts) can re-derive a Repairable cloned voice, or self-heal a
         missing/stale designed voice .pt, before any synth call fires —
         a real, multi-second sidecar clone-distil round trip that showed no
         UI signal at all before this (known-limitation KL-f): the SSE went
         silent and the row looked idle. Mirrors emitVerifying/emitRecovering:
         bumps the no-progress watchdog and holds the bar at the last real
         tick's progress/currentLine (never resets it — a repair can start at
         any point in the chapter). synthesise-chapter.ts's own
         `withVoicePrepareHeartbeat` re-fires the underlying `onVoicePrepare`
         call (and so this) on the groupHeartbeatMs cadence while a derive is
         in flight, so no separate interval is needed here. */
      const emitPreparingVoice = (characterId: string) => {
        bumpProgress();
        broadcast(job, {
          type: 'chapter_preparing_voice',
          chapterId: chapter.id,
          characterId,
          progress: job.lastProgressTick?.progress ?? 0,
          currentLine: job.lastProgressTick?.currentLine ?? 0,
          totalLines,
        });
      };
      /* #2040 — resolve a sentence group's characterId through the book's
         retired-id history (cast-id-history.json) before treating it as
         orphaned, and honour a "not the same character" rejection (#2040
         Task 17). Loaded once per chapter render, not per group — never
         throws (see loadCastIdHistory's own doc comment). Passed through
         WHOLE (fix round 1), not just `.supersededBy` — this is the real
         render path, so it's the one call site where a dropped `rejected`
         mattered most. */
      const { history: castIdHistory } = await loadCastIdHistoryRechecked(bookDir);
      /* Waits out a sidecar respawn on the readiness gate. Shared by the
         mid-synth recovery and the planned between-batches recycle below.

         C2 (Wave 3) — the readiness wait can take up to ~210 s
         (READINESS_TIMEOUT_MS); without a tick the SSE goes silent and the
         client's 30 s "Worker has gone quiet" stall banner fires for what is
         actually a healthy respawn ride-out. Emit a chapter_recovering tick
         immediately + on a 10 s heartbeat so BOTH watchdogs stay fed: the
         server no-progress guard (bumpProgress) and the client stall detector
         (< 30 s). 0.9 progress + the last currentLine keep the bar where
         synthesis left it. Mirrors emitVerifying (srv-31). */
      const rideOutRespawn = async (respawnEngine: TtsEngine): Promise<void> => {
        const emitRecovering = () => {
          bumpProgress();
          broadcast(job, {
            type: 'chapter_recovering',
            chapterId: chapter.id,
            characterId: null,
            /* Hold the bar where synthesis left it rather than snapping to a
               fixed 0.9 — a recycle can fire at any group position, so a hard
               0.9 would visibly REGRESS the bar (e.g. 0.95 → 0.9) for the
               ride-out, then jump forward. Reuse the last real tick's progress
               (same idiom as currentLine below); 0.9 is only the pre-first-tick
               seed. */
            progress: job.lastProgressTick?.progress ?? 0.9,
            currentLine: job.lastProgressTick?.currentLine ?? 0,
            totalLines,
          });
        };
        emitRecovering();
        const beat = setInterval(emitRecovering, 10_000);
        beat.unref?.();
        /* Polls through the supervisor respawn (srv-17b, 120 s budget); throws
           AbortError if the run is paused/displaced mid-wait → propagates out
           of synthesiseChapter as a clean stop (the outer catch returns on
           AbortError). */
        try {
          await ensureSidecarEngineReady(respawnEngine, chapterSignal);
        } finally {
          clearInterval(beat);
        }
      };
      /* #6728 — at most one planned recycle between batches per chapter. */
      let recycledMidChapter = false;
      const result = await synthesiseChapter({
        sentences,
        cast: cast.characters,
        castIdHistory,
        provider,
        modelKey,
        engine,
        resolveForEngine,
        qwenUnavailable,
        /* fs-2 — block the Kokoro fallback on non-English books so an undesigned
           Qwen voice fails the chapter loudly instead of reading the book's
           language through an English voice. English books keep the graceful
           fallback (forbidKokoroFallback = false). */
        forbidKokoroFallback: nonEnglishBook,
        coquiEligible,
        bookLanguage,
        signal: chapterSignal,
        chapterTitleNarration,
        /* fs-38 Wave 3c, Task 23 — no explicit narratorCharacterId here:
           `synthesiseChapter`'s own default now resolves the book's REAL
           narrator row ('narrator' OR 'char-narrator', whichever the cast
           actually has) rather than this call site hardcoding a literal
           that only matched one of the two recognised ids. */
        /* Title-beat ticks so the SSE stream doesn't go silent while the
           pre-body title synth runs (Coqui can take a couple of seconds for
           a short phrase, the stall detector fires at 30 s). currentLine: 0
           keeps the UI's "line N of M" caption at the pre-body state. */
        onTitleStart: () => {
          bumpProgress();
          const tick = {
            chapterId: chapter.id,
            characterId: 'narrator',
            progress: 0.005,
            currentLine: 0,
            totalLines,
          };
          job.lastProgressTick = tick;
          broadcast(job, { type: 'progress', ...tick });
        },
        /* Tick AT THE START of each group so the client's 30s "Worker has
           gone quiet" stall detector resets even when a single group is a
           multi-minute synth call (long narrator block on CPU XTTS).
           Without this, group-complete was the only tick and the SSE went
           silent for the entire duration of each call.

           This job owns its own `synthesiseChapter` call, so its heartbeat
           is independent of any concurrent chapter's job. */
        onGroupStart: ({ group, totalGroups, completed }) => {
          /* currentLine / progress report the COUNT of groups finished so far,
             NOT this group's narrative position. Under parallel dispatch
             (poolWidth > 1) + Qwen batching the in-flight items tick at
             different positions and the heartbeat re-fires them, so a
             position-based currentLine ping-pongs backward (the "17 ↔ 25,
             stalled" bug). `completed` is a single monotonic counter shared by
             every concurrent worker, so it only ever climbs. group.characterId
             still drives the active-speaker highlight. */
          const progress = Math.min(0.99, completed / Math.max(1, totalGroups));
          const tick = {
            chapterId: chapter.id,
            characterId: group.characterId,
            progress,
            currentLine: completed,
            totalLines,
          };
          job.lastProgressTick = tick;
          broadcast(job, { type: 'progress', ...tick });
        },
        onGroupComplete: ({ group, totalGroups, completed }) => {
          /* Real forward progress — a group finished. (We deliberately do NOT
             bump on onGroupStart: withHeartbeat re-fires it every ~10s as a
             local timer regardless of sidecar liveness, so bumping there would
             mask a genuinely wedged synth from the watchdog.) */
          bumpProgress();
          const progress = Math.min(0.99, completed / Math.max(1, totalGroups));
          const tick = {
            chapterId: chapter.id,
            characterId: group.characterId,
            progress,
            currentLine: completed,
            totalLines,
            /* fs-13 — carry the just-completed group's sentence ids so the
               frontend can track an EXACT per-character done SET under
               out-of-order completion (poolWidth > 1 + Qwen batching), instead
               of approximating each character's bar from the chapter-wide
               `currentLine` count. The chapter-level count above is unchanged
               (still the monotonic group count). Only the completion tick
               carries this — the onGroupStart heartbeat must NOT, or a started-
               but-unfinished group would read as done. */
            completedSentenceIds: group.sentenceIds,
          };
          job.lastProgressTick = tick;
          broadcast(job, { type: 'progress', ...tick });
        },
        /* Live per-batch RTF (plan 127). Each completed Qwen batch feeds the
           rolling live-batch window so the dev pill shows throughput that moves
           mid-chapter, not just the per-chapter rollup below. */
        onBatchComplete: ({ genMs, audioMs }) => {
          bumpProgress();
          recordBatchThroughput({ genMs, audioMs });
        },
        /* srv-36 — the post-synth SPK embed pass is CPU-bound and emits no SSE
           tick of its own; feed the no-progress watchdog per embed so a long
           pass (many groups) can't be killed mid-flight (sibling of #1029). */
        onEmbedProgress: bumpProgress,
        /* #1813 — see emitPreparingVoice's own doc comment above. */
        onVoicePrepare: ({ characterId }) => emitPreparingVoice(characterId),
        /* Pre-assembly per-sentence QA gate (segment-qa.ts): re-record a
           sentence whose rendered PCM is dead/silent, has a long internal
           silence run, or drifts far from its text-predicted length, BEFORE
           the chapter is concatenated. Tunable via SEG_QA_MAX_RERECORDS
           (default 2; 0 disables). The thresholds default from segment-qa.ts'
           own env (SEG_QA_*), so we don't pass `segmentQaThresholds` here. */
        maxSegmentRerecords: resolveSegmentQaRerecords(),
        onSegmentRerecord: () => {
          /* Keep both the server no-progress watchdog and the client stall
             timer fed while a suspect sentence re-records (serial, after the
             pool), and re-broadcast the last tick so the SSE isn't silent. No
             new SSE shape — the re-record surfaces as continued progress. */
          bumpProgress();
          if (job.lastProgressTick) broadcast(job, { type: 'progress', ...job.lastProgressTick });
        },
        /* ASR content-QA pass (srv-31) — OFF unless SEG_ASR_ENABLED. Transcribes
           each sentence and re-records "fluent but wrong words" drift. The cast
           names form the proper-noun allowlist; the non-English language hint is
           threaded so the WER is meaningful (Phase 6). Both the per-group
           progress and any drift re-record emit a `chapter_verifying` tick via
           `emitVerifying` (a `progress` tick would reset the row's phase). */
        ...(asrEnabled()
          ? {
              asr: {
                maxRerecords: resolveAsrRerecords(),
                sampleEvery: resolveAsrSampleEvery(),
                language: nonEnglishBook ? bookLanguage : undefined,
                nameAllowlist: buildCastNameAllowlist(cast.characters),
                onProgress: emitVerifying,
                onRerecord: emitVerifying,
              },
            }
          : {}),
        /* C1 (srv-17c, Wave 3) — recover in-loop (preserves completed groups)
           instead of the old outer for-loop that re-rendered the WHOLE chapter
           on a mid-render recycle (the RTF collapse). synthesiseChapter now calls
           this hook from the failed synth site, waits out the respawn on the
           readiness gate, and re-attempts ONLY that work item; every already-
           filled `results[]` slot survives because the function never restarts.
           Recoverable = a transient sidecar-down (recycle/respawn/crash drop, or
           a drain-503 — both `transient` once withTtsRetry's short budget
           exhausts) OR a ChapterSynthTimeoutError (a synth that HUNG because the
           respawned sidecar was still loading the model in-band — non-transient
           by construction, classified recoverable inside withRecycleRecovery).
           MAX_RECYCLE_RECOVERIES is the shared per-chapter budget; on exhaustion
           synthesiseChapter throws RecycleStormError, which the outer catch maps
           to chapter_failed (Task 3 names it). AbortError, poison, and every
           other fatal classifier error still re-throw unchanged. */
        maxRecycleRecoveries: MAX_RECYCLE_RECOVERIES,
        /* #6728 — the sidecar flagged a soft recycle mid-chapter: waiting for
           the chapter boundary can run a long chapter into the hard limit, so
           recycle here, with nothing in flight. A planned recycle does not count
           against the recovery budget; a second flag waits for the boundary. */
        betweenBatches: async ({ nextEngine }) => {
          if (!SIDECAR_ENGINES.has(nextEngine) || chapterSignal.aborted || recycledMidChapter) {
            return;
          }
          /* With auto-start off the supervisor starts nothing after exit 43: leave
             the flag to the chapter boundary, so this chapter is finished first. */
          if (!getResolvedAutoStartSidecar() || !(await getSidecarRecyclePending())) return;
          console.warn(
            `[generation] chapter ${chapter.id} (${chapter.slug}): the voice engine crossed its ` +
              'soft memory limit mid-chapter; restarting it between two batches (completed ' +
              'lines are kept).',
          );
          recycledMidChapter = true; // one attempt, accepted or not.
          /* This restart is ours, so it stays off the supervisor's code-43 streak.
             Marked before the POST: the exit can beat the response. */
          getActiveSupervisor()?.setPlannedRecycle(true);
          if (!(await triggerSidecarRecycle())) {
            getActiveSupervisor()?.setPlannedRecycle(false);
            console.warn('[generation] the restart request was not accepted; carrying on.');
            return;
          }
          await rideOutRespawn(nextEngine);
        },
        onRecoverRecycle: async ({ engine: recEngine, attempt }) => {
          console.warn(
            `[generation] chapter ${chapter.id} (${chapter.slug}): sidecar unavailable ` +
              `mid-synth (recycle/respawn) — riding out the respawn, re-attempt ` +
              `${attempt}/${MAX_RECYCLE_RECOVERIES} (preserving completed groups).`,
          );
          await rideOutRespawn(recEngine);
        },
      });

      /* B1/H1 — synth-only wall, captured BEFORE the loudnorm encode + disk
         write so the RTF rollup measures TTS, not encode. (The old post-
         finalize capture below wrongly folded encode into synthMs.) */
      const synthOnlyMs = Date.now() - synthStartMs;

      /* #3711 — the no-progress watchdog abandoned this chapter: the failure is already
         recorded and the render token may be released, so an abort-ignoring synth that
         resolves late must not write the book (it could recreate a moved folder). */
      if (watchdogFired) return;

      /* All per-group synthesis is done; the next stretch is disk-write
         work (encode MP3 → temp file → segments JSON → atomic rename →
         state.json update). Tell the client so it stops looking like a
         frozen 99 %. This phase has no per-call timeout, so the no-progress
         watchdog is the only ceiling on a wedged ffmpeg/encode here — mark the
         phase (so a stall names "assembly") and bump as we enter it. */
      stallPhase = 'assembly';
      bumpProgress();
      broadcast(job, {
        type: 'chapter_assembling',
        chapterId: chapter.id,
        characterId: null,
        progress: 0.995,
        currentLine: totalLines,
        totalLines,
        totalGroups: result.segments.length,
        durationSec: result.durationSec,
      });

      /* Per-book audio format (plan 72) — defaults to mp3 for state files
         written before the field landed. */
      const audioFormat = bookStateAudioFormat(state);

      /* srv-29 — converged encode + persist tail, split in two (#4320).
         prepareChapterAudio owns the loudnorm encode + sidecars, the advisory QA
         verdict and the per-character drift snapshots, and STAGES the new take
         under no lock; it is shared with the fs-26 splice path so a re-record
         persists the same way. `onEncoded` fires the no-progress watchdog bump
         right after the long encode step. The staging stops at its next part once
         the chapter's signal aborts. expectedSec carries the same char-derived QA
         estimate as before (srv-27). */
      const { staged, audioQa: preparedQa } = await prepareChapterAudio(
        {
          bookId,
          bookDir,
          chapter: { id: chapter.id, slug: chapter.slug, title: chapter.title },
          pcm: result.pcm,
          sampleRate: result.sampleRate,
          durationSec: result.durationSec,
          segments: result.segments,
          cast: cast.characters,
          /* #3362 finding 3 — the same `castIdHistory` loaded above and threaded
             into `synthesiseChapter` (this render's own resolver input), not a
             fresh re-read — see FinalizeChapterAudioInput.castIdHistory's doc
             comment. */
          castIdHistory,
          defaultEngine: engine,
          modelKey,
          audioFormat,
          expectedSec: expectedSec ?? undefined,
          onEncoded: bumpProgress,
          embeddings: result.embeddings,
          /* #3362 pass-6 (🟡1) — this write's `segments` IS the full render:
             every segment here was actually re-synthesised by this call, so
             the field is the literal 'all', never omitted (see
             `FinalizeChapterAudioInput.resynthesizedIndices`'s own doc
             comment for why the field is required rather than defaulting). */
          resynthesizedIndices: 'all',
          /* #2128 — the seq this chapter actually RESOLVED against: the same
             `castIdHistory` object loaded at the top of this render and threaded
             into `synthesiseChapter`, whose `buildCastResolver` call is the only
             one in that file. Stamping the state the render read (rather than
             re-reading the file here) is what closes the mid-render window: a
             long chapter whose alias is recorded while it renders still records
             the state its own bytes were produced from.

             `?? 0` fires only when `loadCastIdHistory` returned its `absent`/
             `degraded` empty default (no `seq` field at all) — a book that has
             never been through the retirement lane, or whose history file is
             unreadable this run. `0` compares as OLDER than every real marker
             (the first `bumpSeqAndStamp` stamps `seq = 1`), so that reads as
             damage until a later render resolves against a real history —
             fail-closed, the same direction `isAudioCurrent` takes everywhere
             else. */
          castHistorySeq: castIdHistory.seq ?? 0,
        },
        chapterSignal,
      );

      /* srv-36 — trigger the render-integrity score pass for the whole book
         now that this chapter's embeddings are on disk. Passes the FULL
         state.chapters list (not `chapter` / `targetChapters`) so the
         centroid is built from all rendered chapters, not just the one that
         just finished. Single-flight + non-fatal (see afterChapterFinalized).
         NOT awaited (#1029): the score pass runs in the background so a slow
         audition-centroid render can't starve the no-progress watchdog and
         stall assembly. `justFinalized` is THIS chapter (GH #1436) — the
         only one afterChapterFinalized may stamp "attempted" for on this
         call; a concurrently-rendering sibling elsewhere in `chapters` must
         not be marked just because it appears in the full book-wide list.
         Also run by the failure path for a take that committed (#4320). */
      let followedUp = false;
      commitAttempt.followUp = () => {
        if (followedUp) return;
        followedUp = true;
        job.children.push(
          afterChapterFinalized({
            bookId,
            bookDir,
            chapters: state.chapters.map((c) => ({ id: c.id, slug: c.slug, uuid: c.uuid })),
            justFinalized: { id: chapter.id, slug: chapter.slug },
            newTakeId: staged.takeId,
            keep: usedQwenTiers,
            ...(qwenInUse
              ? {
                  recomputeKeep: makePostScoreKeepRecompute({
                    bookId,
                    finishedChapterId: chapter.id,
                    finishedQueueEntryId: job.queueEntryId,
                    analysisChapters: analysis.chapters,
                    cast: cast.characters,
                    castIdHistory: postScoreCastIdHistory,
                    defaultEngine: engine,
                    requestQwenModelKey: resolveForEngine('qwen').modelKey,
                    qwenUnavailable,
                    fullCastKeep: fullCastQwenTiers(),
                    ...(nonEnglishNeeds ? { nonEnglish: nonEnglishNeeds } : {}),
                  }),
                  fullCastKeep: fullCastQwenTiers(),
                }
              : {}),
            runModelKey: modelKey,
          }),
        );
      };

      /* The commit phase: named once, so a stall while waiting for the span says
         so. */
      stallPhase = 'commit';
      bumpProgress();
      const committed = await commitRenderedTake({
        bookId,
        bookDir,
        staged,
        opts: {
          base: undefined,
          startTakeId: start.startTakeId,
          signal: chapterSignal,
          // Plan 286 — null when absent; a reviewed job renders exactly one chapter.
          review: job.review,
        },
        attempt: commitAttempt,
        abandoned: () => watchdogFired,
        onSpan: (open) => {
          committing = open;
        },
      });
      if (!committed) return;
      const {
        audioQa,
        audioModelKey: renderedModelKey,
        audioEngines,
        reviewOutcome,
      } = finalizeResultOf(committed, preparedQa);
      if (audioQa.status === 'suspect') {
        console.warn(
          `[generation] chapter ${chapter.id} (${chapter.slug}) flagged SUSPECT by audio QA: ` +
            audioQa.reasons.join(' '),
        );
      }

      commitAttempt.followUp();

      /* Chapter finished — clear the per-chapter tracking so a subscriber
         that arrives between this chapter and the next doesn't see a stale
         in-progress tick replayed against an already-done chapter. The
         audioModelKey rides along so the slice can stamp the chapter
         immediately without waiting for a state.json reload (otherwise
         an in-session engine switch wouldn't flag drift until the user
         navigates away and back).

         Only clear `currentChapterId` if it's still pointing at THIS
         chapter. On the back-compat `*` job a later chapter in the same
         sequential loop may have written its own id into the slot — clearing
         unconditionally would erase a still-valid in-progress marker. */
      if (job.currentChapterId === chapter.id) {
        job.currentChapterId = null;
        job.lastProgressTick = null;
      }
      /* Bug E: bump run-level aggregates BEFORE broadcast so the emitted
         tick carries the post-completion state. */
      job.runInProgress.delete(chapter.id);
      job.completedThisRun.add(chapter.id);

      /* RTF rollup. The sidecar logs per-batch compute rtf; this is the
         end-to-end pipeline figure (synth wall ÷ audio) the operator watches
         while a book renders, plus a rolling run average that also feeds the
         dev top-bar throughput pill (GET /api/generation/stats). Uses
         synthOnlyMs (pre-encode) so the logged/recorded RTF match. */
      const synthSec = synthOnlyMs / 1000;
      const audioSec = result.durationSec;
      const chapterRtf = audioSec > 0 ? synthSec / audioSec : 0;
      /* B1 — the QA sub-cost split (rerecord/transcribe/embed) is only
         meaningful as a per-chapter wall when nothing else rendered at the
         same time; under real interleaving the summed per-block wall
         over-counts (concurrent chapters' QA work overlaps in real time), so
         pass null and let the stats view render n/a rather than a misleading
         number. `job.hadSibling` tracks ACTUAL overlap (see registerJob) —
         a static generationWorkers===1 config read would miss two
         single-worker books rendering simultaneously, or a mid-run
         worker-count change. */
      const oneWorker = !job.hadSibling;
      const roll = recordChapterThroughput({
        chapterId: chapter.id,
        audioSec,
        synthMs: synthOnlyMs,
        title: chapter.title ?? null,
        bookId: job.bookId,
        modelKey,
        rerecordMs: oneWorker ? result.rerecordMs : null,
        transcribeMs: oneWorker ? result.transcribeMs : null,
        embedMs: oneWorker ? result.embedMs : null,
      });
      /* Captured synchronously, right off the record recordChapterThroughput
         just unshifted — `roll.recentChapters` is a LIVE reference to the
         shared history array (generation-stats.ts's `history`), so reading
         index 0 later (e.g. after an `await` in the fire-and-forget telemetry
         block below) could pick up a DIFFERENT chapter's record if another
         completion interleaves first. Reusing this value (instead of
         recomputing the same formula again below) also keeps the throughput
         table's and Resource trends' "QA" columns from silently desyncing if
         the gating logic in generation-stats.ts ever changes on one side
         only. */
      const chapterRerecordRtf = roll.recentChapters[0]?.rerecordRtf ?? null;
      console.info(
        `[generation] chapter ${chapter.id} "${chapter.title ?? ''}" rendered: ` +
          `lines=${totalLines} groups=${result.segments.length} ` +
          `audio=${audioSec.toFixed(1)}s synth=${synthSec.toFixed(1)}s ` +
          `rtf=${chapterRtf.toFixed(2)} (${(audioSec / Math.max(synthSec, 0.001)).toFixed(2)}x realtime); ` +
          `run: ${roll.chapters} ch, ${roll.rtf != null ? `rtf=${roll.rtf.toFixed(2)}` : 'rtf=–'}` +
          (roll.chaptersPerHour != null ? `, ${roll.chaptersPerHour.toFixed(1)} ch/hr` : ''),
      );

      /* fs-20 — per-run resource telemetry. FIRE-AND-FORGET: never await, never
         block the hot path. A best-effort sidecar /health probe (its own 2 s
         budget) supplies the VRAM + committed-host figures; a timeout / down
         sidecar just records nulls. */
      void (async () => {
        let vramReservedMb: number | null = null;
        let vramTotalMb: number | null = null;
        let committedHostMb: number | null = null;
        /* Only probe the sidecar for a sidecar-backed engine — a cloud engine
           (gemini) has no local model to report VRAM for, and probing it would
           touch the sidecar needlessly (side-11 boundary-recycle guard). */
        if (SIDECAR_ENGINES.has(engine)) {
          try {
            const health = await probeSidecarHealth();
            if (health.status === 'reachable') {
              vramReservedMb = health.vramReservedMb ?? null;
              vramTotalMb = health.vramTotalMb ?? null;
              committedHostMb = health.committedMb ?? null;
            }
          } catch {
            /* leave nulls — the probe is best-effort observability. */
          }
        }
        await appendTelemetry({
          at: new Date().toISOString(),
          bookId: job.bookId,
          bookTitle: state.title ?? null,
          chapterId: chapter.id,
          title: chapter.title ?? null,
          modelKey,
          rtf: audioSec > 0 ? chapterRtf : null,
          rerecordRtf: chapterRerecordRtf,
          audioSec,
          wallSec: synthSec,
          vramReservedMb,
          vramTotalMb,
          committedHostMb,
        });
      })();

      broadcast(job, {
        type: 'chapter_complete',
        chapterId: chapter.id,
        characterId: null,
        progress: 1,
        currentLine: totalLines,
        totalLines,
        /* The engine the audio ACTUALLY rendered in (per-character routing,
           plan 108), not the request default — so a narrator-on-Qwen chapter
           regenerated under a Kokoro default doesn't flash a false Kokoro
           drift badge (false-drift fix, 2026-06-07). */
        audioModelKey: renderedModelKey,
        audioEngines,
        /* Belt-and-suspenders with the assembling tick (see line 616).
           The assembling tick is the primary carrier, but it can be missed
           when the page is hidden / the cross-book guard drops it / a
           parallel-chapter race coalesces ticks. Repeating
           durationSec on chapter_complete guarantees the chapter row in
           the Listen view shows the real audio length by the time the
           Done pill flips, even if assembling was lost on the wire. */
        durationSec: result.durationSec,
        /* srv-27 — advisory QA verdict so the frontend can stamp a "Suspect"
           badge the moment the Done pill flips, without a state.json reload. */
        audioQa,
        /* Plan 285/286 — present only when finalize was asked to record review state. */
        ...(reviewOutcome === undefined ? {} : { reviewOutcome }),
        /* #5396 — the A/B entry this commit recorded, so a preview knows its own. */
        ...recordedRevisionIdField(chapter.id, commitAttempt, reviewOutcome),
        /* Plan 285 — only the chapter actually rendered with `review`; the
           replay loop above never carries it. */
        ...(job.review !== null && job.chapterId === chapter.id ? { reviewChapter: true } : {}),
      });

      /* srv-16 — server-authoritative completion. The chapter is rendered +
         persisted, so mark its queue entry done now rather than waiting for the
         frontend to POST /complete on stream close (which a crash / closed tab
         skips). Only for a genuine single-chapter queue job — the back-compat
         `*` walker (chapterId null) carries no per-chapter entry. */
      if (job.queueEntryId != null && job.chapterId === chapter.id) {
        void markQueueEntryDoneOnDisk(job.queueEntryId, chapter.id);
      }
      }; /* end renderBody */

      if (stallGuard) {
        stallTimer = setInterval(
          () => {
            if (!committing && Date.now() - lastProgressAt >= noProgressMs) {
              watchdogFired = true;
              chapterCtrl.abort(); // best-effort cancel of any abort-aware in-flight synth
              /* The error's own phase type predates `commit`; its message names
                 whichever phase it is given. */
              rejectStall?.(
                new ChapterStallError(
                  noProgressMs,
                  stallPhase as ConstructorParameters<typeof ChapterStallError>[1],
                ),
              );
            }
          },
          Math.min(noProgressMs, 15_000),
        );
        const body = renderBody(chapterCtrl.signal).catch((err) => {
          /* After the watchdog fires, the body's own AbortError (the expected
             downstream of our chapterCtrl.abort) is swallowed so stallGuard's
             ChapterStallError is the rejection the outer catch sees. */
          if (watchdogFired) return;
          throw err;
        });
        await Promise.race([body, stallGuard]);
      } else {
        await renderBody(chapterCtrl.signal);
      }
    } catch (e) {
      /* AbortError = our own controller fired (regen displacement or
         explicit /pause). Don't report it as a chapter failure — silently
         exit the worker; the outer `idle` + cleanup below handles the rest. */
      if ((e as { name?: string })?.name === 'AbortError') {
        /* Drop the in-flight marker before breaking — keeps cross-book
           runInProgress accurate if the abort race left us mid-chapter. */
        job.runInProgress.delete(chapter.id);
        return;
      }
      /* A ChapterStallError is the no-progress watchdog firing — record the
         clear stall message (non-fatal: a single stalled chapter fails and the
         queue advances; the cascade counter below still escalates if stalls
         repeat across chapters, which signals a systemic wedge). */
      const isStall = (e as { name?: string })?.name === 'ChapterStallError';
      /* C3 (Wave 3) — RecycleStormError: synthesiseChapter exhausted the in-loop
         recycle-recovery budget on a single chapter (the sidecar thrashed while
         rendering it). Short-circuit BEFORE describeSynthesisError so the named
         code/remediation ride through (the taxonomy entry would also classify it
         correctly, but the literal object keeps the wording owned here and avoids
         re-deriving it). Non-fatal per chapter. The run-stop is the queue PAUSE
         set below (on the queue path: one POST = one chapter, so the
         cross-chapter cascade can never escalate). The cascade still escalates
         only on the back-compat `*` job, which loops many chapters in one POST. */
      const isRecycleStorm = (e as { name?: string })?.name === 'RecycleStormError';
      /* T7 (Wave 3b2) — UnresolvableClonedVoiceError: the resolver pre-pass
         in synthesiseChapter found one or more assigned cloned voices that
         can't render as themselves this run. Short-circuit BEFORE
         describeSynthesisError (same reason as isStall/isRecycleStorm above)
         so the error's OWN message — which already names every affected
         voice and its reason (revoked / missing sample / wrong engine / ...)
         via UnresolvableClonedVoiceError.fromList — rides through as
         errorReason instead of being replaced by the taxonomy's static,
         reason-neutral copy. The taxonomy entry (failure-taxonomy.ts) still
         owns the code/remediation classification for any other caller. */
      const isClonedVoiceBroken = (e as { name?: string })?.name === 'UnresolvableClonedVoiceError';
      /* #4320 — the commit's own sentence is already curated; the signature scan
         could reclassify its words ("free disk space"), so it rides through. */
      const isNotCommitted = e instanceof TakeNotCommittedError;
      const initial = isStall
        ? /* #4320 (D4) — a stall while the commit waited between spans: something
             holds the chapter's audio or the book, and the sidecar is not the cause. */
          stallPhase === 'commit'
          ? {
              errorReason: COMMIT_STALL_ERROR,
              fatal: false,
              code: 'unknown' as FailureCode,
              remediation: FAILURE_REMEDIATIONS.unknown.remediation,
            }
          : {
              errorReason: (e as Error).message,
              fatal: false,
              code: 'synth-timeout' as FailureCode,
              remediation:
                'Click Retry on this chapter. If it stalls repeatedly, restart the TTS sidecar to ' +
                'clear a wedged GPU state, then retry.',
            }
        : isRecycleStorm
          ? {
              errorReason: FAILURE_REMEDIATIONS['recycle-storm'].userMessage,
              fatal: false,
              code: 'recycle-storm' as FailureCode,
              remediation: FAILURE_REMEDIATIONS['recycle-storm'].remediation,
            }
          : isClonedVoiceBroken
            ? {
                errorReason: (e as Error).message,
                fatal: false,
                code: 'cloned-voice-broken' as FailureCode,
                remediation: FAILURE_REMEDIATIONS['cloned-voice-broken'].remediation,
              }
            : isNotCommitted
              ? {
                  errorReason: (e as Error).message,
                  fatal: false,
                  code: 'unknown' as FailureCode,
                  remediation: FAILURE_REMEDIATIONS.unknown.remediation,
                }
              : describeSynthesisError(e, engine);
      let { errorReason, fatal } = initial;
      /* #4320 (D2) — a take that committed is never recorded as a failed render:
         its sentence says it was saved (R3-7), and which one depends only on
         whether a retry could ever record the rest. */
      const detailsPending = await takeLandedDespiteFailure(
        bookId,
        bookDir,
        chapter.slug,
        commitAttempt,
      );
      if (detailsPending) errorReason = takeDetailsPendingSentence(e);
      const takeCode = detailsPending
        ? 'take_details_pending'
        : e instanceof TakeNotCommittedError
          ? e.code
          : undefined;
      /* fs-19 — the structured code + remediation ride alongside the legacy
         reason on both the broadcast and the persisted state. Const (not part of
         the cascade re-write below, which only touches the human reason). */
      const { code: errorCode, remediation } = initial;
      if (isStall) {
        console.error(
          `[generation] chapter ${chapter.id} (${chapter.slug}) STALLED during ${stallPhase}: ` +
            `no progress for ${Math.round(noProgressMs / 1000)}s — recorded as failed so the queue advances.`,
        );
        if (stallPhase === 'synthesis') {
          await forceSidecarRecycle(
            `chapter ${chapter.id} stalled ${Math.round(noProgressMs / 1000)}s during synthesis`,
          );
        }
      } else if (isRecycleStorm) {
        const recoveries = (e as { recoveries?: number })?.recoveries ?? MAX_RECYCLE_RECOVERIES;
        console.error(
          `[generation] chapter ${chapter.id} (${chapter.slug}) RECYCLE STORM: sidecar recycled ` +
            `${recoveries}× on one chapter — recorded non-fatal. On the queue path the run is ` +
            `stopped by pausing the queue (below); the back-compat \`*\` job relies on the cascade.`,
          e,
        );
        /* C3 (Wave 3) — recycle storm on the QUEUE path: pause the queue so a
           thrashing sidecar stops the run instead of grinding chapter after
           chapter. The dispatcher fires ONE POST per chapter, so the cross-chapter
           cascade below (recordNonFatal) can never escalate on this path — this
           server-side pause is the faithful "stop the run". #6420 — written and
           announced BEFORE the recycle and the chapter_failed broadcast: a sibling
           chapter can close while either is pending, and the page must already
           know the queue is paused. fatal stays false (the queue-pause is the
           run-stop; flipping fatal would needlessly take the `*`-job
           controller.abort() path). BEST-EFFORT: a queue-write hiccup must never
           mask the real chapter failure, so this is wrapped + warns on error only.
           The back-compat `*` job (no queueEntryId) is untouched — it keeps
           relying on the cascade. */
        if (job.queueEntryId != null) {
          try {
            await serializeQueueMutation(async () => {
              const before = await readQueueFile(queueJsonPath());
              await writeQueueFile(queueJsonPath(), setPaused(before, true));
            });
            /* #6420 — tell the page only once the pause is on disk. No chapterId:
               the client reads an unrecognised tick with one as progress. */
            broadcast(job, { type: 'queue_paused', errorCode: 'recycle-storm' });
            console.error(
              '[generation] RECYCLE STORM: paused the queue — restart the TTS sidecar / ' +
                'restore headroom, then resume.',
            );
          } catch (pauseErr) {
            console.warn(
              `[generation] failed to pause the queue after a recycle storm on chapter ${chapter.id}:`,
              pauseErr,
            );
          }
        }
        await forceSidecarRecycle(
          `chapter ${chapter.id} hit a recycle storm (${recoveries} in-loop recoveries exhausted)`,
        );
      } else {
        console.error(`[generation] chapter ${chapter.id} (${chapter.slug}) failed:`, e);
      }
      if (!fatal) {
        const cascadeResult = recordNonFatal(cascade, errorReason);
        if (cascadeResult.fatal) {
          fatal = true;
          errorReason = `${errorReason} (Stopping run — same failure repeated across chapters; fix the upstream cause before retrying.)`;
        }
      }
      /* #4320 (R4-7) — the take committed, so before the terminal frame its
         parked writes are tried again and it is followed up as a success is. */
      if (detailsPending) {
        await replayCommittedTake(bookId, bookDir, chapter.slug);
        commitAttempt.followUp();
        if (job.queueEntryId != null && job.chapterId === chapter.id) {
          await markQueueEntryDoneOnDisk(job.queueEntryId, chapter.id);
        }
      }
      /* Bug E: failed chapter is no longer in progress (and it is not counted as
         done either — runDone stays put). */
      job.runInProgress.delete(chapter.id);
      broadcast(job, {
        type: 'chapter_failed',
        chapterId: chapter.id,
        errorReason,
        /* fs-19 — structured failure class + remediation so the frontend can
           render a concrete "what to do" line under the reason without parsing
           it. */
        errorCode,
        remediation,
        /* #4320 — the take codes: `take_repair_pending`, `take_details_pending`. */
        ...(takeCode ? { code: takeCode } : {}),
        /* #5034 — the A/B entry this take owes, so the client waits for exactly that one. */
        ...(detailsPending ? owedRevisionIdField(chapter.id, commitAttempt) : {}),
      });
      /* Durably record the failure in state.json so the chapter survives a
         reload / queue-clear as "Failed · reason" instead of re-hydrating as
         the misleading "Queued" (no audio on disk → absent from
         completedSlugs). Mirrors the success-path read-modify-write above.
         Wrapped in try/catch so a persistence hiccup never masks the real
         synthesis failure the user needs to see. Not for a take that
         committed (#4320, D2): its audio is the new take. */
      try {
        const statePath = stateJsonPath(bookDir);
        /* #3700 — same per-book state.json lock as the commit's success-path
           stamp: a failing chapter must not clobber (or be
           clobbered by) a sibling's concurrent state.json write. */
        if (!detailsPending) await withStateJsonLock(statePath, async () => {
          const prev = await readStateJsonWithRecovery(statePath);
          if (prev) {
            const next: BookStateJson = {
              ...prev,
              chapters: prev.chapters.map((c) =>
                c.id === chapter.id
                  ? {
                      ...c,
                      generationState: 'failed',
                      generationError: errorReason,
                      /* fs-19 — persist the structured class + remediation so a
                         reloaded failed chapter re-hydrates with its "what to do"
                         line, not just the reason. */
                      generationErrorCode: errorCode,
                      generationRemediation: remediation,
                    }
                  : c,
              ),
              updatedAt: new Date().toISOString(),
            };
            await writeStateJsonAtomic(statePath, { ...next, language: next.language ?? null });
          }
        });
      } catch (persistErr) {
        /* #3625 — a state-lock timeout is deliberately swallowed here, like a
           disk fault: `chapter_failed` already went out over SSE, and this stamp
           is only a reload annotation. The raw error (with the lock key) stays in
           the log and never reaches a client. */
        console.warn(
          `[generation] failed to persist error state for chapter ${chapter.id}:`,
          persistErr,
        );
      }
      if (fatal) {
        /* Back-compat `*` job only: set the flag AND abort the signal so the
           sequential loop stops at the next chapter. On a single-chapter job
           (the common queue path) there are no further chapters, so this is
           just a clean stop. Cross-chapter cascade no longer spans separate
           dispatcher POSTs — each chapter fails independently. */
        cascadeFatal = true;
        if (!controller.signal.aborted) controller.abort();
      }
    } finally {
      /* Tear down the no-progress watchdog + the parent-abort bridge on every
         exit path (success, failure, stall, pause) so neither leaks a timer or
         a listener across chapters. */
      if (stallTimer) clearInterval(stallTimer);
      controller.signal.removeEventListener('abort', onParentAbort);
    }
  };

  /* Run-start VRAM hygiene: evict any resident Qwen base tier this run won't
     use, so a pure-1.7B render doesn't co-reside the 0.6B base (~1.2 GB) and
     vice-versa. Runs before this POST's chapter synth (the queue dispatcher
     sends one POST per chapter, so it re-runs per chapter; each POST's target is
     K(book), the tiers the book's unfinished chapters will use (`computeRunQwenNeeds`),
     so a tier stays warm until the last chapter that uses it has rendered and is then
     freed at a later POST). The needs go through `chapterQwenTierNeeds`, which resolves
     the cast's per-character ttsModelKey against the run default with the SAME
     elevate-only precedence synthesise-chapter's routeFor uses, so a character whose
     stored tier is stale/lower than the run default can't make this precompute evict
     the tier routeFor is about to request (which forced a cold mid-run load on chapter 1,
     defeating the whole point of this precompute). `computeUsedQwenTiers` (the whole
     cast) is only the fall-back when the queue or the helper can't be read. A genuinely
     mixed-tier book still keeps both. Best-effort; a down / recycling sidecar skips. */
  if (qwenInUse && targetChapters.length > 0 && (usedQwenTiers.keep06 || usedQwenTiers.keep17)) {
    /* #4066 — a run that loads the Quality (1.7B) base also drops an on-GPU
       Kokoro here (owner decision); a run with no 1.7B is unchanged. #1393 —
       this POST has registered its own job by now (the reconcile runs just
       before the chapter loop), so the starting run is visible to every other
       evictor for the reconcile's own round trip. "Another generation active"
       is therefore `anotherGenerationActiveAtStart`, captured BEFORE
       registerJob: read here, `isAnyGenerationActive()` would count this run's
       own job and Kokoro would never drop. The gate sees only
       OTHER work: generation jobs plus an in-flight splice
       or QA repair (which `activeGenerationBooks()` alone cannot see). The drop
       therefore applies to the first chapter POST of a run, and is skipped
       while anything else is live — but two first POSTs arriving together can
       both see nothing and both drop. Bounded cost, not a no-op: the second
       drop can unload a Kokoro the first job just reloaded for a fallback
       line; that line then fails and goes through the transient retry. A later
       chapter's POST (one per chapter, sibling chapters are live) and the
       post-score re-assert in triggerScoring must not unload a Kokoro a
       sibling chapter's fallback line may be using.
       #4445 — the whole reconcile (not just the Kokoro drop) is skipped while
       work OTHER than this book's own is active (`otherTierWorkActive`: a render
       on another book, any splice or QA repair, any voice design or variant mint, another
       book's score pass): the
       reconcile can unload a Qwen tier that work is using. Same-book sibling
       chapters are excluded from that check, so they still reconcile with Kokoro
       kept, as above. The 1.7B is additionally never dropped while a Quality render is
       live (`keepQualityResident`: a stale own-book keep after a mid-run tier change); a
       sibling's 0.6B is covered by `sameBookTierUnion` (its `tierNeeds`, also when a character
       was RAISED to Quality with 2+ workers). Only a character LOWERED in the score pass (one
       worker) stays accepted — it costs a reload and retry.
       The reconcile awaits `GET /health` before it posts `/unload`, so it is handed a
       function: after the health probe it re-reads `otherTierWorkActive` and K(book) and
       returns null (skip) when other work registered in that round trip. */
    if (otherTierWorkActive(bookId)) {
      console.info(
        '[generation] run-start tier reconcile skipped: other GPU work is active',
      );
    } else {
      await keepForRunStart(usedQwenTiers, anotherGenerationActiveAtStart)
        .then((target) =>
          reconcileResidentQwenTiers(() => keepAfterHealth(bookId, bookTierKeep(), null, target)),
        )
        .catch((e) =>
          console.warn('[generation] tier reconcile skipped:', (e as Error).message),
        );
    }
  }

  /* One queue worker = one chapter. The dispatcher fires a separate POST per
     chapter (chapterIds:[id], force:true), so the queue's N workers ARE the
     concurrency authority — N chapters run concurrently across all books,
     including sibling chapters of the same book. There is no within-book
     pool here any more; this job renders exactly its target(s).

     The common case is a single chapter. The back-compat path (no chapterIds
     or a multi-id caller) walks `targetChapters` sequentially under one job —
     no pool, no cross-book impact — purely so legacy / direct callers still
     get every requested chapter. Real GPU concurrency is bounded by the
     `gpuSemaphore` each `synthesize` acquires; the queue bounds how many
     chapter jobs exist at once. */
  for (const chapter of targetChapters) {
    if (controller.signal.aborted || cascadeFatal) break;
    await processOneChapter(chapter);
    /* side-11 item 2 — at this chapter boundary, if the sidecar has crossed the
       SOFT committed threshold, trigger a CLEAN recycle now (drain → respawn)
       instead of waiting for the hard watchdog to fire mid-chapter. The POST is
       awaited so that, when the sidecar answers in time, its 503 fence is up
       before this job's SSE closes; either way the NEXT chapter's
       `ensureSidecarEngineReady` gate waits while `recycle_pending` is set. Sidecar
       engines only (cloud engines have nothing to recycle); skipped on abort. */
    if (!controller.signal.aborted && SIDECAR_ENGINES.has(engine)) {
      if (await getSidecarRecyclePending()) await triggerSidecarRecycle();
    }
  }

  deregisterJob(key, job);

  /* Broadcast idle + end every attached response (the starter + any
     subscribers that joined via page reload / mid-run open). After this
     point the job is dead; the next /generation POST sees no existing
     entry and starts a fresh run. */
  endAllSubscribers(job, { type: 'idle' });

  } catch (e) {
    /* A throw out of the chapter loop (outside processOneChapter's own handling)
       skips the normal-path deregisterJob / endAllSubscribers above. Without this the
       job stays in `inFlightByChapter` / `inFlightByBook` forever -- every later POST
       for the chapter would see a phantom in-flight job, `isGenerationActive` would
       stay true, and EVERY attached subscriber (not just the starter) would never get
       a terminal frame. Give them the curated failure frame (never the raw message) and
       `idle`, then rethrow so the caller still logs it. */
    deregisterJob(key, job);
    broadcast(job, couldNotStart(e));
    endAllSubscribers(job, { type: 'idle' });
    throw e;
  } finally {
    /* #3711 — wait for the un-awaited children that write the book. They resolve once
       scoring's own `runBookJob` registration has (triggerScoring), so by the time this
       render's token is released scoring's is already held (a trigger queued behind a
       pass in flight resolves at once; that pass holds its own). In a `finally` so a
       `fn` that throws after pushing a child still waits for it. */
    await drainChildren(job);
  }
    }, { refuseIfLive: 'analysis' });
  } catch (e) {
    console.error('[generation] job registration failed', e);
    send(couldNotStart(e));
    send({ type: 'idle' });
    return res.end();
  }
  if (registered === BOOK_GONE) {
    send({ type: 'chapter_failed', errorReason: 'Book not found.' });
    send({ type: 'idle' });
    return res.end();
  }
  /* #3436 -- refused while an analysis is registered: the rebuild of the analysis cache mid-run
     races its persist. The check is atomic with the token add (inside book-op) and nothing has
     flushed yet (the job's first statement does), so this is a plain JSON 409 -- the
     `Content-Type` pre-set to SSE for the pre-registration frames is dropped first. */
  if ('busy' in registered) {
    startingQueueEntries.delete(res);
    if (queueEntryId != null) {
      await serializeQueueMutation(async () => {
        const before = await readQueueFile(queueJsonPath());
        const after = requeueRefusedEntry(before, queueEntryId);
        if (after !== before) await writeQueueFile(queueJsonPath(), after);
      }).catch((e: unknown) => {
        console.warn(
          `[generation] failed to requeue queue entry ${queueEntryId} after book_busy:`,
          (e as Error).message,
        );
      });
    }
    res.removeHeader('Content-Type');
    return res
      .status(409)
      .json({ error: busySentence(registered.busy, 'render'), code: 'book_busy' });
  }
  try {
    await registered.done;
  } catch (e) {
    /* The render callback threw (the registration itself succeeded). Log the raw error;
       the client gets the same curated terminal frame as a registration failure, never
       the raw message, and only if the stream is not already ended. */
    console.error('[generation] render job failed', e);
    if (!res.writableEnded) {
      send(couldNotStart(e));
      send({ type: 'idle' });
      res.end();
    }
  }
});

/* POST /api/books/:bookId/generation/pause — explicit pause signal.
   Browser reload also closes the SSE, so we can't piggyback on that any
   more (see RunningJob comment block above). This endpoint is the single
   signal the route uses to stop a running job: middleware POSTs here on
   setPaused(true), the loop's AbortError catch fires, all subscribers
   get an `idle` tick and their responses end.

   Idempotent: returns 200 even when no job is running (treats it as a
   no-op so a double-click on Pause doesn't 404). */
generationRouter.post('/:bookId/generation/pause', (req: Request, res: Response) => {
  const { bookId } = req.params;
  /* Abort EVERY in-flight job for the book — with per-chapter jobs a book may
     have several concurrent chapters, and the local-analyzer halt needs the
     GPU freed for ALL of them, not just one. */
  const jobs = inFlightByBook.get(bookId);
  let aborted = false;
  if (jobs) {
    for (const job of jobs) {
      if (!job.controller.signal.aborted) {
        job.controller.abort();
        aborted = true;
      }
    }
  }
  res.status(200).json({ ok: true, paused: (jobs?.size ?? 0) > 0 || aborted });
});
