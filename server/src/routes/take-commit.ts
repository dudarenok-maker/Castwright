/* The take protocol's route side (#4320; spec
   2026-11-13-chapter-take-lifecycle-design.md §4.1 "Where a partial job reads
   its base", §5.A "Retries and the watchdog", "Failure handling"; D1, D2, D4,
   R3-7, R4-7, R7-5, R8-2), shared by generation and the partial writers: a
   partial job's base-read span, the commit with its between-span retry, and what
   to do for a take that committed although the job is failing. */

import { readFile } from 'node:fs/promises';
import { BOOK_GONE, withBookOp, type BookHandle } from '../workspace/book-op-lock.js';
import {
  TAKE_JOURNAL_CONFLICT_ERROR,
  TAKE_REPAIR_PENDING_ERROR,
  classifyReplayFailure,
  commitTake,
  discardStaged,
  ensureTakeIdentity,
  findChapterAudio,
  findPreviousAudio,
  isTakeId,
  listTakeJournals,
  livePartPath,
  reconcileBook,
  reconcileSlug,
  releaseStaging,
  runWithRecordStepBudget,
  takeCommitted,
  takeRevisionId,
  type CommitTakeOptions,
  type CommitTakeResult,
  type ReviewOutcome,
  type StagedTake,
  type TakeId,
} from '../workspace/chapter-take.js';
import {
  FS_FAILURE_REQUEST_ERROR,
  FS_PERMANENT_FAILURE_REQUEST_ERROR,
  isLockAcquisitionTimeout,
  requestFailureMessageFs,
} from '../workspace/file-lock.js';
import { audioDir } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';
import type { ChapterSegmentsFile } from '../audio/finalize-chapter-write.js';

/* A take that was not committed, a chapter refused before it was rendered
   included. The message is the curated, path-free sentence the job fails with,
   passed through as written; `code` is the frame's take code, when it has one. */
export class TakeNotCommittedError extends Error {
  override readonly name = 'TakeNotCommittedError';
  readonly code: 'take_repair_pending' | undefined;

  constructor(message: string, code?: 'take_repair_pending') {
    super(message);
    this.code = code;
  }
}

/* The sentence of a commit given up while it waited between spans (D4). */
export const COMMIT_STALL_ERROR =
  "the chapter's audio file is in use (an export or clip may be running); the render was not saved";

/* A partial writer's compare-and-swap failed: its base is no longer the live take. */
export const TAKE_CHANGED_ERROR = 'the chapter changed while this ran; retry';

const SEGMENTS_UNREADABLE_ERROR =
  'Chapter segments metadata is missing or unreadable — re-render the chapter.';

/* R3-7: the take committed and a later step of its commit failed. The second is
   for a disk or folder that refuses writes, which no repair gets past. */
const TAKE_DETAILS_PENDING_ERROR =
  'the new take was saved, but its details could not be recorded; they will be repaired';
const TAKE_DETAILS_PENDING_PERMANENT_ERROR =
  'The new take was saved, but its details could not be recorded. Check free disk space and folder permissions.';

/** The `take_details_pending` sentence for what the commit threw. */
export function takeDetailsPendingSentence(err: unknown): string {
  return requestFailureMessageFs(err, TAKE_DETAILS_PENDING_ERROR) ===
    FS_PERMANENT_FAILURE_REQUEST_ERROR
    ? TAKE_DETAILS_PENDING_PERMANENT_ERROR
    : TAKE_DETAILS_PENDING_ERROR;
}

/** The `take_details_pending` frame's owed-entry fields (#5034). A take that owes
    an A/B entry (a review was asked for and a take became previous) names it as
    `revisionId`, so a client waits for exactly that one; one that owes none (a
    first render, a render or QA repair without review) says `reviewOutcome:
    'none'`. Neither when the commit never reported (an older shape). */
export function owedRevisionIdField(
  chapterId: number,
  attempt: CommitAttempt,
): { revisionId: string } | { reviewOutcome: 'none' } | Record<string, never> {
  if (!attempt.takeId || attempt.entryOwed === undefined) return {};
  return attempt.entryOwed
    ? { revisionId: takeRevisionId(chapterId, attempt.takeId) }
    : { reviewOutcome: 'none' };
}

/** The live `chapter_complete` frame's entry id (#5396, owner option (c) part 1).
    When the commit recorded an A/B entry (`reviewOutcome: 'recorded'`), the frame
    names it, so a client holding an ordinary preview knows its own entry. Nothing
    otherwise (`none`, `failed`, or no outcome). */
export function recordedRevisionIdField(
  chapterId: number,
  attempt: CommitAttempt,
  reviewOutcome: ReviewOutcome | undefined,
): { revisionId: string } | Record<string, never> {
  if (reviewOutcome !== 'recorded' || !attempt.takeId) return {};
  return { revisionId: takeRevisionId(chapterId, attempt.takeId) };
}

/* Per-chapter no-progress ceiling (2026-06-02 the drowning bell ch52 stall), in
   ms. Generation's watchdog aborts a chapter that makes NO forward progress — no
   group/batch completes and no assembly milestone lands — for this long, and
   records a `generationError` instead of hanging the queue forever with no
   breadcrumb. This is the whole-chapter catch-all that complements the per-CALL
   `SIDECAR_CALL_TIMEOUT_MS`: it covers the post-synth assembly phase (encode /
   ffmpeg loudnorm / disk), which has no per-call ceiling, AND any synth wedge
   that survives a disabled/raised call timeout. Generous default (12 min) —
   comfortably above the longest legitimate single batch (~5 min observed) and
   the 10-min per-call ceiling, so a normally-slow batch or a recycle-respawn
   ride-out never false-trips. A partial job, which has no watchdog, bounds its
   commit waits by the same value. `0` disables. */
export function chapterNoProgressMs(): number {
  const raw = Number(process.env.CHAPTER_NO_PROGRESS_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 720_000;
}

/* What a job's failure path needs to know about its take (D2). */
export interface CommitAttempt {
  /** Set once `commitTake` has been handed the take. */
  takeId?: StagedTake['takeId'];
  /** Set once the commit's journal is open: whether the take owes an A/B review
      entry (#5034). Unset until then. */
  entryOwed?: boolean;
  /** `no`: nothing of the take can be live. `maybe`: `commitTake` is running or
      threw. `yes`: it answered `committed`. */
  committed: 'no' | 'maybe' | 'yes';
}

/* Between-span waits of a commit that found book-op or a file held: 1 s, 2 s,
   4 s, then every 5 s. */
const COMMIT_RETRY_DELAYS_MS = [1000, 2000, 4000, 5000];

/* Resolves after `ms`, or at once when `signal` aborts. Never rejects: the caller
   reads the signal. */
function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal.aborted) done();
    else signal.addEventListener('abort', done, { once: true });
  });
}

let retrySleep = waitUnlessAborted;

/** The wait between commit retries and between record-step attempts. */
export function commitRetrySleep(ms: number, signal: AbortSignal): Promise<void> {
  return retrySleep(ms, signal);
}

/** Test-only — replace `commitRetrySleep`'s wait; `null` restores it. */
export function __setCommitRetrySleepForTests(sleep: typeof waitUnlessAborted | null): void {
  retrySleep = sleep ?? waitUnlessAborted;
}

export type BaseRead =
  /* `base`: the id of the live take `segFile` and `audio` were read from. */
  | { ready: true; base: TakeId; segFile: ChapterSegmentsFile; audio: Buffer }
  /* The job ends before anything is staged, with this curated, path-free sentence. */
  | { ready: false; errorReason: string; code?: 'take_repair_pending' };

/* Replay, mint, then read the live take, all under one book-op handle. */
async function readBase(book: BookHandle, slug: string, noAudioError: string): Promise<BaseRead> {
  const listing = await listTakeJournals(book);
  await reconcileBook(book, listing, { touches: [slug] });
  await reconcileSlug(book, slug, { listing });
  /* A partial job cannot commit without a base id, so a failed mint is thrown. */
  await ensureTakeIdentity(book, slug);
  const root = audioDir(book.bookDir);
  const audioFile = findChapterAudio(root, slug);
  if (!audioFile) return { ready: false, errorReason: noAudioError };
  const segFile = await readJson<ChapterSegmentsFile>(livePartPath(root, slug, 'segments')).catch(
    (err: unknown) => {
      if (err instanceof SyntaxError) return null;
      throw err;
    },
  );
  const base = segFile?.takeId;
  if (!segFile || !Array.isArray(segFile.segments) || !segFile.segments.length || !isTakeId(base)) {
    return { ready: false, errorReason: SEGMENTS_UNREADABLE_ERROR };
  }
  return { ready: true, base, segFile, audio: await readFile(audioFile.path) };
}

/** A partial job's base-read span, opened right after its registration. A journal
    stuck on a move step ends the job at once; a record step that fails gets the
    record-step budget, three attempts in fresh spans. Never throws. */
export async function openBaseReadSpan(input: {
  bookId: string;
  bookDir: string;
  slug: string;
  /** The route's sentence for a chapter with no live audio. */
  noAudioError: string;
}): Promise<BaseRead> {
  const { bookId, bookDir, slug, noAudioError } = input;
  /* Lock order in the base-read span: `book-op` → `book` → `state-json`, and `book-op` → `revisions`; never nested. */
  /* This span's own retries are never aborted. A job displaced while it runs
     learns that from its own controller afterwards. */
  const { signal } = new AbortController();
  try {
    const result = await runWithRecordStepBudget(
      (run: (book: BookHandle) => Promise<void>) =>
        withBookOp(bookId, run, { backfill: false, hintDir: bookDir }),
      (book) => readBase(book, slug, noAudioError),
      { sleep: (ms) => commitRetrySleep(ms, signal) },
    );
    if (result === BOOK_GONE) return { ready: false, errorReason: 'Book not found.' };
    if ('ready' in result) return result;
    return { ready: false, errorReason: result.message };
  } catch (err) {
    console.warn(`[take-commit] ${slug}: the base take cannot be read:`, err);
    switch (classifyReplayFailure(err)) {
      case 'move':
        return { ready: false, errorReason: TAKE_REPAIR_PENDING_ERROR, code: 'take_repair_pending' };
      case 'conflict':
        return { ready: false, errorReason: TAKE_JOURNAL_CONFLICT_ERROR };
      default:
        return { ready: false, errorReason: requestFailureMessageFs(err, FS_FAILURE_REQUEST_ERROR) };
    }
  }
}

/* Remove a staged take this job will not commit, in a short span of its own.
   Best-effort: a part that stays behind is the take sweep's to remove once the
   id is released. */
async function sweepStagedTake(bookId: string, bookDir: string, staged: StagedTake): Promise<void> {
  try {
    await withBookOp(bookId, () => discardStaged(staged), { backfill: false, hintDir: bookDir });
  } catch (err) {
    console.warn(`[take-commit] failed to remove the staged take for ${staged.slug}:`, err);
  } finally {
    releaseStaging(staged.takeId);
  }
}

export type CommittedTake = Extract<CommitTakeResult, { outcome: 'committed' }> & {
  /** Whether a take became previous in this commit. */
  hasPreviousAudio: boolean;
};

/* A job's commit site: the only book-op spans its take is written in. A commit
   that cannot run yet is retried BETWEEN spans, over the same staged set:
   - book-op not acquired (a lock timeout before the span's callback ran) or a
     held file: until the signal aborts. The bound is the caller's no-progress
     watchdog, so no retry counts as progress, or `waitLimitMs`;
   - a failed record step: three attempts in all.
   Nothing else is retried. `onSpan` tells a watchdog when a span is open.
   Answers `null`, committing nothing, when `abandoned` says a watchdog gave the
   job up while this waited for a span; throws the signal's AbortError when it
   aborts during a wait, and `TakeNotCommittedError` for a take it gives up on.
   Every exit that leaves the staged set with this job removes it. */
export async function commitRenderedTake(input: {
  bookId: string;
  bookDir: string;
  staged: StagedTake;
  opts: CommitTakeOptions;
  attempt: CommitAttempt;
  abandoned?: () => boolean;
  onSpan?: (open: boolean) => void;
  /** For a job with no watchdog: once this long has passed since the call, a
      take that still waits is given up. 0 or absent: no limit. */
  waitLimitMs?: number;
}): Promise<CommittedTake | null> {
  const { bookId, bookDir, staged, opts, attempt, waitLimitMs } = input;
  /* False once `commitTake` has taken the staged set over: it removes or
     installs it, or leaves it named by a journal. */
  let ownsStaged = true;
  let hasPreviousAudio = false;
  /* What `commitTake` threw in the open span. Rethrown once the span has closed,
     so the record-step budget never counts it and `entered` decides it: nothing
     thrown from inside a span is retried, a lock timeout included. */
  const thrown: unknown[] = [];

  const wait = async (ms: number): Promise<void> => {
    await commitRetrySleep(ms, opts.signal);
    opts.signal.throwIfAborted();
  };
  const giveUpAt = waitLimitMs ? Date.now() + waitLimitMs : null;
  let waits = 0;
  const backOff = async (): Promise<void> => {
    if (giveUpAt !== null && Date.now() >= giveUpAt) {
      throw new TakeNotCommittedError(COMMIT_STALL_ERROR);
    }
    await wait(COMMIT_RETRY_DELAYS_MS[Math.min(waits++, COMMIT_RETRY_DELAYS_MS.length - 1)]);
  };

  /* Lock order in a render's, splice's or QA repair's commit span: `book-op` → `book` → `state-json`, and `book-op` → `revisions`; never nested. */
  const openSpan = async (run: (book: BookHandle) => Promise<void>) => {
    for (;;) {
      let entered = false;
      thrown.length = 0;
      try {
        const answer = await withBookOp(
          bookId,
          async (book) => {
            entered = true;
            input.onSpan?.(true);
            try {
              await run(book);
            } finally {
              input.onSpan?.(false);
            }
          },
          { backfill: false, hintDir: bookDir },
        );
        if (thrown.length > 0) throw thrown[0];
        return answer;
      } catch (err) {
        if (entered || !isLockAcquisitionTimeout(err)) throw err;
        console.warn(`[take-commit] book-op is busy; ${staged.slug} will commit in a later span:`, err);
        await backOff();
      }
    }
  };

  const commitInSpan = async (book: BookHandle): Promise<CommitTakeResult | null> => {
    if (input.abandoned?.()) return null;
    ownsStaged = false;
    attempt.takeId = staged.takeId;
    attempt.committed = 'maybe';
    try {
      const result = await commitTake(book, staged, {
        ...opts,
        onEntryOwed: (owed) => {
          attempt.entryOwed = owed;
        },
      });
      attempt.committed = result.outcome === 'committed' ? 'yes' : 'no';
      /* These two keep the staged set for a retry. */
      if (result.outcome === 'retry' || result.outcome === 'record-step-failed') ownsStaged = true;
      /* N6: a take became previous exactly when previous audio is there now,
         read before the span lets another writer in. */
      if (result.outcome === 'committed') {
        hasPreviousAudio = findPreviousAudio(audioDir(book.bookDir), staged.slug) !== null;
      }
      return result;
    } catch (err) {
      thrown.push(err);
      return null;
    }
  };

  try {
    for (;;) {
      const result = await runWithRecordStepBudget(openSpan, commitInSpan, { sleep: wait });
      if (result === null) return null;
      if (result === BOOK_GONE) throw new TakeNotCommittedError('Book not found.');
      switch (result.outcome) {
        case 'committed':
          return { ...result, hasPreviousAudio };
        case 'retry':
          await backOff();
          break;
        case 'record-step-failed':
          console.warn(`[take-commit] a record step failed before ${staged.slug} could commit:`, result.err);
          throw new TakeNotCommittedError(
            requestFailureMessageFs(result.err, FS_FAILURE_REQUEST_ERROR),
          );
        case 'repair-pending':
          throw new TakeNotCommittedError(TAKE_REPAIR_PENDING_ERROR, 'take_repair_pending');
        case 'changed':
          if (opts.base !== undefined) throw new TakeNotCommittedError(TAKE_CHANGED_ERROR);
          /* A partial writer's answer: a full render passes no base. */
          throw new Error(`[take-commit] the full render of ${staged.slug} was refused as changed`);
      }
    }
  } finally {
    if (ownsStaged) await sweepStagedTake(bookId, bookDir, staged);
  }
}

/* Whether the job's take is committed although the job is failing (D2):
   `takeCommitted`, read in a short span. A read that cannot run answers false, so
   no frame claims a save that was not seen. */
export async function takeLandedDespiteFailure(
  bookId: string,
  bookDir: string,
  slug: string,
  attempt: CommitAttempt,
): Promise<boolean> {
  const { takeId, committed } = attempt;
  if (committed !== 'maybe' || !takeId) return committed === 'yes';
  try {
    const answer = await withBookOp(bookId, (book) => takeCommitted(book, slug, takeId), {
      backfill: false,
      hintDir: bookDir,
    });
    return answer === true;
  } catch (err) {
    console.warn(`[take-commit] could not tell whether the take of ${slug} committed:`, err);
    return false;
  }
}

/* One replay of a committed take's journal in a fresh span: it makes the writes
   the commit parked. Best-effort here: what still fails stays journalled for the
   next entry point on the slug. */
export async function replayCommittedTake(
  bookId: string,
  bookDir: string,
  slug: string,
): Promise<void> {
  try {
    await withBookOp(bookId, (book) => reconcileSlug(book, slug), {
      backfill: false,
      hintDir: bookDir,
    });
  } catch (err) {
    console.warn(`[take-commit] ${slug}: the committed take's details are still not recorded:`, err);
  }
}
