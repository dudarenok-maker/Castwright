/* POST /api/books/:bookId/chapters/{merge,split,reorder}

   Applies a structural restructure operation to the persistent book layout:
   1. Pure transform via workspace/restructure.ts (state.json shape +
      ChapterHint[] + sentences + audio op plan + sentence remap).
   2. Atomically write manuscript-hints.json (the restructured chapter bodies,
      #3703; first, so its failure changes nothing), state.json (rotating
      backup) and manuscript-edits.json.
      The edits rewrite is journalled first, and replayed at the next
      restructure or server start (#4227).
   3. Replace the in-memory ManuscriptRecord (putManuscript) so subsequent
      analysis / generation calls see the new structure.
   4. Apply the audio op plan via the relabel journal (delete content-
      changed chapter audio; rename renumbered-only chapter audio +
      rewrite the embedded chapterId/chapterTitle in segments.json).
   5. Rebuild the analysis cache from the freshly-written manuscript-edits
      .json so its outer chapter-id keying tracks the new structure.
      Plan 70c — earlier behaviour wiped the cache outright, which broke
      post-restructure generation (generation reads the cache, not
      manuscript-edits.json, and halted on the empty file).

   The book's `book-op` lock (#3711) serialises concurrent restructure calls
   so the persistence writes can't interleave, and holds a folder rename
   off until the whole restructure has landed. Without the lock,
   two parallel reorders could each pick up the same `state.chapters`
   snapshot, both successfully write, and the second clobber the first
   silently.

   The route is synchronous — Phase 1 re-analysis is NOT triggered.
   See `docs/features/archive/51-restructure-chapters.md` for the full design. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import {
  applyMerge,
  HintsOutOfSyncError,
  ChapterAnalysisMismatchError,
  hintsRefusalBody,
  assertHintsPairWithState,
  parseTitlesPairWithState,
  applySplit,
  applyReorder,
  applyExclude,
  backfillTitleSynthesized,
  GENERIC_TITLE_RE,
  applyRefreshTitles,
  applyRename,
  touchedChapterIds,
  pendingMovesAfterRestructure,
  pendingDropsFromPlan,
  chapterIdMapByUuid,
  staleTakeClearSlugs,
  carryMergedAwayKeys,
  restructureIdMapByUuid,
  type MergeOp,
  type SplitOp,
  type ReorderOp,
  type ExcludeOp,
  type RenameOp,
  type RestructureResult,
  type RestructureSentence,
} from '../workspace/restructure.js';
import type { BookStateJson } from '../workspace/scan.js';
import {
  BOOK_GONE,
  peekBook,
  readBookStateOrThrow,
  withBookOp,
  bookJobKinds,
  type BookHandle,
} from '../workspace/book-op-lock.js';
import { busySentence } from './book-state.js';
import { withBookLock } from '../workspace/book-lock.js';
import { carryEmptiedChapterIds, emptiedChapterIds } from '../workspace/emptied-chapters.js';
import { beginRestructure, endRestructure } from '../workspace/restructure-gate.js';
import { reconcilePendingAfterRestructure } from '../workspace/revisions-store.js';
import { planLedgerCarry, withLedgerLock, type LedgerCarry } from '../workspace/script-review-ledger.js';
import {
  manuscriptFingerprint,
  sameFingerprint,
  type ManuscriptFingerprint,
} from '../workspace/manuscript-fingerprint.js';
import {
  audioDir,
  castJsonPath,
  manuscriptEditsJsonPath,
  manuscriptHintsJsonPath,
  stateJsonPath,
} from '../workspace/paths.js';
import { writeJsonAtomic } from '../workspace/state-io.js';
import { sliceRevision } from '../workspace/slice-revision.js';
import {
  clearRestructureEditsJournal,
  replayRestructureEditsJournal,
  keptJournalError,
  PendingRestructureJournalError,
  writeRestructureEditsJournal,
} from '../workspace/restructure-edits-journal.js';
import { judgeParsePairing as judgeHintsPairing } from '../workspace/hints-mismatch.js';
import { readEditsForHintsCheck, sentencesOf, type EditsForCheck } from '../workspace/hints-proof-io.js';
import {
  buildHintsEntry,
  composeHintsFile,
  readManuscriptHints,
  removeManuscriptHints,
  sha256Hex,
  writeManuscriptHints,
} from '../workspace/manuscript-hints.js';
import { safeSegment } from '../util/safe-path.js';
import {
  readCurrentStateJson,
  saveMatchingStateCopy,
  StateFileHiddenError,
  writeStateJsonAtomic,
} from '../workspace/state-migrate.js';
import { requestFailureMessageFs, withStateJsonLock } from '../workspace/file-lock.js';
import { ensureChapterUuids } from '../workspace/chapter-uuid.js';
import { getOrHydrateManuscript, putManuscript, type ManuscriptRecord } from '../store/manuscripts.js';
import { refreshCacheFromEdits } from '../store/analysis-cache-rebuild.js';
import { loadAnalysisCache } from '../store/analysis-cache.js';
import { existsOnRecheck, onRecheck } from '../workspace/rename-optional.js';
import { deleteSubsetAnalysisState } from '../store/analysis-state.js';
import { parseManuscript } from '../parsers/index.js';
import { extractorVersionOf } from '../parsers/version.js';
import { looksLikeTitle, MAX_SUBTITLE_LEN } from '../parsers/text.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  classifyReplayFailure,
  ensureTakeIdentity,
  hasPreviousAudio,
  listTakeJournals,
  reconcileBook,
  restoreHintsPrior,
  runRelabelForward,
  unlinkTakeJournal,
  writeRelabelJournal,
  type RelabelJournal,
  type RelabelPartRef,
} from '../workspace/chapter-take.js';
import {
  chapterAudioExists,
  isTakeId,
  livePartPath,
  mintJournalId,
  parseBookJournalName,
  previousPartPath,
  TAKE_SUFFIXES,
  takeSuffixPath,
} from '../workspace/take-fields.js';
import { reconcileSlugForBookWideEntry, takeEntryRefusalOf, TakeEntryRefusal } from './take-entry-refusal.js';

export const chaptersRestructureRouter = Router();

/** The one 500 a restructure answers when an audio group fails on a move step, whatever the code (R8-2). */
export const RESTRUCTURE_AUDIO_PENDING_SENTENCE =
  "The chapters were changed, but some audio files could not be moved into place. Castwright will keep trying for a minute. If that does not work, close any other program using the book's folder, and check free disk space and the folder's permissions. Castwright finishes the move the next time one of these chapters is rendered or its take is changed, or when it restarts.";

/* R4-2: 1 s, 2 s, 4 s, then every 5 s, for up to 60 s. */
const RELABEL_RETRY_HEAD_MS = [1000, 2000, 4000];
const RELABEL_RETRY_STEP_MS = 5000;
const RELABEL_RETRY_WINDOW_MS = 60_000;

/* The restructure's background relabel retries (R4-2, #4324). A detached `setTimeout` chain, never
   inside the request's span (it has returned): each attempt is its own `withBookOp`, running
   `reconcileBook` book-wide. It stops when no book journal is left or the book is gone; every
   failure (a lock timeout included) is logged and swallowed, since the next attempt, an entry
   point or the boot fsck finishes the journal. Timers are `unref()`'d so they never hold the
   process open at shutdown. */
function scheduleRelabelRetries(bookId: string, attempt = 0, elapsedMs = 0): void {
  const delay = attempt < RELABEL_RETRY_HEAD_MS.length ? RELABEL_RETRY_HEAD_MS[attempt]! : RELABEL_RETRY_STEP_MS;
  if (elapsedMs + delay > RELABEL_RETRY_WINDOW_MS) return;
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const left = await withBookOp(bookId, async (h) => {
          const listing = await listTakeJournals(h);
          await reconcileBook(h, listing, { touches: 'book-wide' });
          return (await listTakeJournals(h)).otherJournals.some((name) => parseBookJournalName(name) !== null);
        });
        if (left === BOOK_GONE || left === false) return;
      } catch (e) {
        console.error('[chapters-restructure] a background relabel retry failed', e);
      }
      scheduleRelabelRetries(bookId, attempt + 1, elapsedMs + delay);
    })();
  }, delay);
  timer.unref?.();
}

/* Best-effort: any parse failure leaves the state untouched. Skips the parse
   unless some keyless, non-user-titled chapter has a generic "Chapter N" title.
   Returns the parsed title/flag lists (or null) WITHOUT touching state: the parse
   is slow, so it runs outside the state-json lock (#3700) and the caller applies
   `backfillTitleSynthesized` to the fresh read inside it. */
async function parseForLegacyTitleFlags(
  state: Parameters<typeof backfillTitleSynthesized>[0],
  bookDir: string,
): Promise<{ titles: string[]; flags: boolean[] } | null> {
  /* Only a keyless, non-overridden chapter whose title looks generic can be
     flagged (renumbering and both refresh passes act on that shape alone), so
     a book without one never needs the parse. */
  if (
    !state.chapters.some(
      (c) =>
        !Object.hasOwn(c, 'titleSynthesized') &&
        !c.titleOverridden &&
        GENERIC_TITLE_RE.test(c.title.trim()),
    )
  ) {
    return null;
  }
  const manuscriptPath = join(bookDir, state.manuscriptFile);
  if (!existsSync(manuscriptPath)) return null;
  try {
    const parsed = await parseManuscript({
      buffer: await readFile(manuscriptPath),
      fileName: state.manuscriptFile,
      sourcePath: manuscriptPath,
      // #4217: an implicit re-read parses with the version the book's stamp names.
      extractorVersion: extractorVersionOf(state),
    });
    return {
      titles: parsed.chapters.map((c) => c.title),
      flags: parsed.chapters.map((c) => c.titleSynthesized === true),
    };
  } catch {
    return null;
  }
}
/** The slow, write-free span of a restructure -- #3711's two-span pattern. It
    runs BEFORE `book-op`, off a `peekBook` that takes no lock and feeds no write:
    the ManuscriptRecord hydrate and the legacy-title parse (a full manuscript
    parse), plus the fingerprint they were taken against. */
interface RestructurePrep {
  fingerprint: ManuscriptFingerprint | null;
  legacyParse: { titles: string[]; flags: boolean[] } | null;
  /** The peeked book, for a route's own advisory parse (refresh-titles). */
  peeked: { bookDir: string; state: BookStateJson };
}

async function prepareRestructure(
  bookId: string,
): Promise<RestructurePrep | { early: { status: number; body: unknown } }> {
  const peeked = await peekBook(bookId);
  if (!peeked) return { early: { status: 404, body: { error: 'Book not found.' } } };
  if (!peeked.state.manuscriptId) {
    return {
      early: {
        status: 400,
        body: { error: 'Book has no manuscript id — cannot restructure.' },
      },
    };
  }

  /* Hydrate the manuscript record (the slow parse) before the lock, so the
     commit's lookup is usually warm. The commit re-reads the record for the id
     the locked state names (review pass 5); when the ids agree that is usually
     the record cached here. It is safe because a hydrate never caches a record
     a `putManuscript` / `removeManuscript` superseded while it was reading
     (review pass 6, `store/manuscripts.ts`). */
  const record = await getOrHydrateManuscript(peeked.state.manuscriptId);
  if (!record) {
    return {
      early: {
        status: 404,
        body: { error: 'Manuscript not found on disk.' },
      },
    };
  }

  /* #3628/#3700 — the legacy-title parse is slow (a full manuscript parse), so
     it runs BEFORE the locks, off the peeked state; only the cheap
     `backfillTitleSynthesized` application happens inside, on the fresh read.
     The fingerprint is taken BEFORE the parse, so a change during it is seen. */
  const fingerprint = await manuscriptFingerprint(peeked.bookDir, peeked.state.manuscriptFile);
  const legacyParse = await parseForLegacyTitleFlags(peeked.state, peeked.bookDir);
  return { fingerprint, legacyParse, peeked };
}

/** #3837 (plan 290) -- how a parse-fallback record's pairing with state.json was
    judged before the leaf. `main`: the check could not run, and the leaf applies
    today's rule (count/id plus the positional title check). `checked`: the
    sentence check ran, and the leaf re-checks that its inputs are unchanged. */
type ParsePairing =
  /* `editsUnread`: the edits file was held or unreadable when the check read it (#6912). */
  | { mode: 'main'; editsUnread?: true }
  | {
      mode: 'checked';
      paired: boolean;
      /** #5145 -- set when the check refused with `alt === 0`: the chapter whose saved sentences are in no chapter. */
      mismatch?: { chapterId: number; chapterTitle: string };
      chapterIds: number[];
      manuscriptId: string | undefined;
      editsKind: 'ok' | 'absent';
      editsSha: string | null;
    };

/** The refusal for a book the pairing check judged mispaired (#5145): its own code when the
    chapter's saved sentences are in no chapter at all, else today's `hints_out_of_sync`. */
function mispairedError(pairing: ParsePairing | null): HintsOutOfSyncError | ChapterAnalysisMismatchError {
  return pairing?.mode === 'checked' && pairing.mismatch
    ? new ChapterAnalysisMismatchError(pairing.mismatch.chapterId, pairing.mismatch.chapterTitle)
    : new HintsOutOfSyncError();
}

/** #6912 -- the edits, looked for twice: one miss is not proof there are none. */
async function readEditsOnRecheck(bookDir: string): Promise<EditsForCheck> {
  const found = await onRecheck(async () => {
    const read = await readEditsForHintsCheck(bookDir);
    return read.kind === 'absent' ? null : read;
  });
  return found ?? { kind: 'absent' };
}

/** #6912 -- the check judged the book without its edits file. */
const judgedWithoutEdits = (pairing: ParsePairing | null): boolean =>
  pairing?.mode === 'main' ? pairing.editsUnread === true : pairing?.editsKind === 'absent';

/** #6912 -- the edits file is not there, yet the book has sentences. Fixed and path-free. */
class SentencesHiddenError extends Error {
  constructor() {
    super(
      "Castwright could not read this book's sentences, so nothing was changed. Try again in a moment. If it keeps happening, open the manuscript view. If it shows the lines, change who speaks one of them to save them all again, then check your latest changes. If it shows none, reload the page. If there are still none, use Re-analyse (or Retry) on every chapter in the Generate view, twice.",
    );
    this.name = 'SentencesHiddenError';
  }
}

/** #6912 -- two looks cannot outlast a long hide, so a sign decides whether an absent edits file
    is a book without sentences: a confirmed cast whose cast.json is there, or an analysis cache
    that holds some (or that reached Confirm). A cast.json or a cache that cannot be read counts.
    `castConfirmed` alone is no sign: a 1.18.0 backup restores it with no cast and no sentences. */
async function hasSentencesToLose(
  bookDir: string,
  state: Pick<BookStateJson, 'manuscriptId' | 'castConfirmed'>,
): Promise<boolean> {
  return (
    (state.castConfirmed === true && (await existsOnRecheck(castJsonPath(bookDir)))) ||
    (await onRecheck(async () => {
      try {
        const cache = await loadAnalysisCache(state.manuscriptId);
        return cache.confirmReached === true || Object.values(cache.chapters).some((list) => list.length > 0);
      } catch (err) {
        console.warn('[chapters-restructure] the analysis cache could not be read:', err);
        return true;
      }
    }))
  );
}

/** Runs under the `book` lock, BEFORE `withStateJsonLock` (A6): the check takes
    up to about a second on the largest books, and the 10-second leaf must not
    wait on it. It writes nothing, and the edits read here never throws (a corrupt
    or unreadable file falls back to main's rule; the leaf's own read fails as
    today). `null` for a record that is not a parse fallback. */
async function judgeParsePairing(bookDir: string, record: ManuscriptRecord): Promise<ParsePairing | null> {
  if (record.hintsSource !== 'parse') return null;
  /* Absent: the leaf's own read answers 404. Unreadable throws the curated
     BookStateUnreadableError, which the route answers verbatim, as today. */
  const state = await readStateForChange(bookDir);
  if (!state) return { mode: 'main' };
  try {
    assertHintsPairWithState(state, record.chapterHints);
  } catch {
    return { mode: 'main' };
  }
  /* The check pairs by index and the transforms by id; the two agree only on
     ids 1..n in order on both sides (archived plan 51 invariant 1). An impure
     record (hints a restructure transformed in memory without persisting them)
     is judged by main's rule and never re-hydrated (A1). With the stale-evidence
     marker set the saved sentences predate this chapter list, so they are no
     evidence. */
  const { chapterHints, parseTitles } = record;
  const pure =
    parseTitles !== undefined &&
    chapterHints.length === parseTitles.length &&
    chapterHints.every((h, i) => h.parseIndex === i);
  const positional =
    state.chapters.every((c, i) => c.id === i + 1) && chapterHints.every((h, i) => h.id === i + 1);
  if (!pure || !positional || state.sentencesPredateChapters === true) return { mode: 'main' };
  const edits = await readEditsOnRecheck(bookDir);
  if (edits.kind !== 'ok' && edits.kind !== 'absent') return { mode: 'main', editsUnread: true };
  const verdict = judgeHintsPairing({
    stateChapters: state.chapters,
    sentences: edits.kind === 'ok' ? sentencesOf(edits.value) : [],
    parse: chapterHints.map((h, i) => ({ title: parseTitles[i] ?? null, body: h.body })),
    evidenceLess: 'title',
  });
  if (verdict.kind !== 'paired') {
    console.warn(`[chapters-restructure] ${record.manuscriptId}: parse-fallback hints do not pair with state`, verdict);
  }
  return {
    mode: 'checked',
    paired: verdict.kind === 'paired',
    ...(verdict.kind === 'mismatch'
      ? {
          mismatch: {
            chapterId: verdict.chapterIds[0]!,
            chapterTitle: state.chapters.find((c) => c.id === verdict.chapterIds[0])?.title ?? '',
          },
        }
      : {}),
    chapterIds: state.chapters.map((c) => c.id),
    manuscriptId: state.manuscriptId,
    editsKind: edits.kind,
    editsSha: edits.kind === 'ok' ? edits.sha256 : null,
  };
}

/** One operation's pure transform. `slugsWithTakes` (R8-7) names every slug that has a take on
    disk (live or previous), so a legacy chapter with a take but no `audioRenderedAt` still
    moves with its chapter. */
type RestructureTransform = (
  state: Parameters<typeof applyMerge>[0],
  hints: Parameters<typeof applyMerge>[1],
  sentences: Parameters<typeof applyMerge>[2],
  advisoryValid: boolean,
  parseTitles: ReadonlyArray<string | null> | undefined,
  hintsSource: 'persisted' | 'parse' | undefined,
  parseChapterCount: number | undefined,
  slugsWithTakes: ReadonlySet<string>,
) => RestructureResult;

/** The fixed 500 for a restructure whose slug plan changed between step 0 and its closure
    (R8-7, R7-9): a title refresh landed in the gap. Nothing was written; a retry re-plans. */
const RESTRUCTURE_PLAN_CHANGED_ERROR =
  "This book's chapters changed while the restructure was starting, so nothing was changed. Try again.";

/** `buildAudioOps`' map of which slugs are a `from`, a `to`, a `drop` or a `clearStalePrevious`
    (spec Restructure, step 0). Sorted and unique, so two plans compare by value. */
interface SlugPlan {
  from: string[];
  to: string[];
  drop: string[];
  clearStalePrevious: string[];
}

function slugPlanOf(
  result: RestructureResult,
  oldChapters: BookStateJson['chapters'],
): SlugPlan {
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  const renames = result.audioOps.flatMap((op) => (op.kind === 'rename' ? [op] : []));
  return {
    from: uniq(renames.map((op) => op.from)),
    to: uniq(renames.map((op) => op.to)),
    drop: uniq(result.audioOps.flatMap((op) => (op.kind === 'delete' ? [op.from] : []))),
    clearStalePrevious: staleTakeClearSlugs(result.state.chapters, result.audioOps, oldChapters),
  };
}

const samePlan = (a: SlugPlan, b: SlugPlan): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Every slug of `chapters` with a take on disk: live by §4.2's predicate, or previous (R8-7). */
function slugsWithTakesOf(bookDir: string, chapters: BookStateJson['chapters']): Set<string> {
  const root = audioDir(bookDir);
  const slugs = new Set<string>();
  for (const c of chapters) {
    if (chapterAudioExists(root, c.slug) || hasPreviousAudio(root, c.slug)) slugs.add(c.slug);
  }
  return slugs;
}

/** What step 0 read from disk for one slug of the plan, after everything it changed. The
    relabel journal (a later step) carries these; this step only reads them. */
interface SlugRead {
  takeId: string | null;
  prevTakeId: string | null;
  /** No live take, a previous one: the only copy. */
  onlyCopy: boolean;
}

/** What step 0 hands to the next step. */
interface Step0 {
  plan: SlugPlan;
  reads: Map<string, SlugRead>;
}

/** What `settleRestructureSlugs` hands the closure: the pairing it judged (the closure reuses it, so
    the check runs once per request, twice when the edits file was missed the first time;
    `undefined` when it never got that far), and the settled plan (`null` when the plan could not be
    built). */
interface Step0Outcome {
  pairing: ParsePairing | null | undefined;
  settled: Step0 | null;
  /* #6912 -- the edits of a book with sentences were not there: nothing was settled, and the
     closure refuses (after its own journal replay, which has the first word). */
  editsHidden?: true;
}

async function readTakeIdOf(path: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { takeId?: unknown };
    return isTakeId(parsed.takeId) ? parsed.takeId : null;
  } catch {
    return null;
  }
}

/** `manuscript-hints.json` as it is now, its text verbatim (the relabel journal's `hintsPrior`). */
async function readHintsPrior(
  bookDir: string,
): Promise<{ existed: true; content: string } | { existed: false; content: null }> {
  try {
    return { existed: true, content: await readFile(manuscriptHintsJsonPath(bookDir), 'utf8') };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { existed: false, content: null };
  }
}

/** The relabel journal of this restructure's audio ops (spec Restructure, `relabelTakes`): `stage`
    from the renames that have a take on disk (temp `<from>.relabel-<jid>-<k>`), `drop` from the
    delete ops (a delete on a slug that is also a rename source is skipped: its files are moving
    away intact), `clearStalePrevious` from the plan, cursor `planned`, `eventFolder` fixed now.
    `null` when all three groups are empty: there is no audio to move. The ids and `onlyCopy` are
    step 0's reads (after everything it changed). */
function buildRelabelJournal(
  bookDir: string,
  result: RestructureResult,
  settled: Step0,
  hintsPrior: RelabelJournal['hintsPrior'],
): RelabelJournal | null {
  const root = audioDir(bookDir);
  const jid = mintJournalId();
  const partsAt = (slug: string) => TAKE_SUFFIXES.filter((suffix) => existsSync(takeSuffixPath(root, slug, suffix)));
  const renames = result.audioOps.flatMap((op) => (op.kind === 'rename' ? [op] : []));
  const renameSources = new Set(renames.map((op) => op.from));
  const stage: RelabelJournal['stage'] = [];
  for (const op of renames) {
    const parts = partsAt(op.from);
    if (parts.length === 0) continue;
    stage.push({
      from: op.from,
      to: op.to,
      temp: `${op.from}.relabel-${jid}-${stage.length}`,
      takeId: settled.reads.get(op.from)?.takeId ?? null,
      prevTakeId: settled.reads.get(op.from)?.prevTakeId ?? null,
      parts,
      newChapterId: op.newChapterId,
      newChapterTitle: op.newChapterTitle,
    });
  }
  const drop: RelabelJournal['drop'] = [];
  for (const op of result.audioOps) {
    if (op.kind !== 'delete' || renameSources.has(op.from) || drop.some((d) => d.slug === op.from)) continue;
    const parts = partsAt(op.from);
    if (parts.length === 0) continue;
    drop.push({ slug: op.from, parts, onlyCopy: settled.reads.get(op.from)?.onlyCopy ?? false });
  }
  const clearStalePrevious = settled.plan.clearStalePrevious;
  if (stage.length === 0 && drop.length === 0 && clearStalePrevious.length === 0) return null;
  return {
    op: 'relabel',
    jid,
    cursor: 'planned',
    hintsPrior,
    stage,
    drop,
    clearStalePrevious: [...clearStalePrevious],
    landing: [],
    lost: [],
    unreadable: [],
    eventFolder: `${new Date().toISOString().slice(0, 10)}-${jid}`,
  };
}

/** `relabelTakes`' step 0 (spec Restructure, R7-3, R8-3, R6-10). Runs under book-op -> gate and
    OUTSIDE `book`, except for the short slug-plan read, which takes `book` and releases it. It
    settles every slug the plan names (book journals first, then each slug's own journals; a
    `drop` slug never promotes, R7-3) and mints a take id for every chapter with a take, so the
    ids exist before the restructure's closure. Returns `null` when the plan cannot be built
    (the closure then refuses or fails the same way, writing nothing). A failed settle throws a
    `TakeEntryRefusal`. */
async function settleRestructureSlugs(
  book: BookHandle,
  prep: RestructurePrep,
  manuscriptId: string,
  transform: RestructureTransform,
  opKind: 'restructure' | 'exclude',
  includeIds: readonly number[],
  regroupedIds: readonly number[],
): Promise<Step0Outcome> {
  const { bookDir } = book;
  /* `judged`: the pairing an earlier build judged. A later build reuses it, so the hints proof
     runs once per request and the closure's leaf re-checks the inputs that check judged (M16) --
     except a verdict judged without the edits file, which is judged again once the file is there. */
  const buildPlan = (judged?: ParsePairing | null) => withBookLock(book.bookId, async (): Promise<Step0Outcome & { plan?: SlugPlan }> => {
    const none: Step0Outcome = { pairing: undefined, settled: null };
    /* The pairing check below reads the edits file an interrupted restructure's journal rewrites
       (#4227), so the replay precedes it here as it does in the closure (a no-op there). */
    /* #6856 -- refused before step 0 writes anything. */
    if ((await replayRestructureEditsJournal(book.bookDir, book.bookId)) === 'kept') {
      throw await keptJournalError(book.bookDir);
    }
    const record = await getOrHydrateManuscript(manuscriptId);
    if (!record) return none;
    const freshState = await readStateForChange(bookDir);
    if (!freshState) return none;
    const advisoryValid = sameFingerprint(prep.fingerprint, await manuscriptFingerprint(bookDir, freshState.manuscriptFile));
    const legacyParse = advisoryValid ? prep.legacyParse : null;
    let pairing = judged !== undefined ? judged : await judgeParsePairing(bookDir, record);
    const editsRead = await readEditsOnRecheck(bookDir);
    if (judgedWithoutEdits(pairing) && editsRead.kind !== 'absent') {
      pairing = await judgeParsePairing(bookDir, record);
    }
    const unplanned: Step0Outcome = { pairing, settled: null };
    if (editsRead.kind === 'corrupt' || editsRead.kind === 'unreadable') return unplanned;
    /* #6912 -- no plan, so step 0 settles no take and mints no id over a hidden file. */
    if (editsRead.kind === 'absent' && (await hasSentencesToLose(bookDir, freshState))) {
      return { ...unplanned, editsHidden: true };
    }
    const edits =
      editsRead.kind === 'ok' ? (editsRead.value as { sentences?: RestructureSentence[] } | null) : null;
    const state = legacyParse
      ? backfillTitleSynthesized(freshState, legacyParse.titles, legacyParse.flags)
      : freshState;
    ensureChapterUuids(state);
    const hintsMispaired =
      pairing === null
        ? false
        : pairing.mode === 'checked'
          ? !pairing.paired
          : record.parseTitles !== undefined && !parseTitlesPairWithState(state, record.parseTitles);
    /* The closure refuses a mispaired book before it transforms: no plan, nothing to settle. */
    if (opKind !== 'exclude' && hintsMispaired) return unplanned;
    const alignedHints = record.chapterHints.map((h) => {
      const sc = state.chapters.find((c) => c.id === h.id);
      return sc ? { ...h, title: sc.title, excluded: sc.excluded ? true : undefined } : h;
    });
    const oldChapters = state.chapters.map((c) => ({ ...c }));
    const parseChapterCount =
      record.parseChapterCount ??
      (record.chapterHints.length > 0 && record.chapterHints.every((h) => h.parseIndex !== undefined)
        ? record.chapterHints.length
        : undefined);
    const slugsWithTakes = slugsWithTakesOf(bookDir, state.chapters);
    try {
      const result = transform(
        state,
        alignedHints,
        edits?.sentences ?? [],
        advisoryValid,
        pairing?.mode === 'main' ? record.parseTitles : undefined,
        record.hintsSource,
        parseChapterCount,
        slugsWithTakes,
      );
      return { pairing, settled: null, plan: slugPlanOf(result, oldChapters) };
    } catch {
      /* The closure's own transform answers the same 400 / 409. */
      return unplanned;
    }
  });
  let first = await buildPlan();
  /* #6912 -- one more build before step 0 gives up on hidden sentences: a short hide may be over. */
  if (first.editsHidden) first = await buildPlan(first.pairing);
  if (!first.plan) return { pairing: first.pairing, settled: null, editsHidden: first.editsHidden };
  try {
    await reconcileBook(book, await listTakeJournals(book), { touches: 'book-wide' });
  } catch (err) {
    console.warn('[chapters-restructure] the book journals could not be settled:', err);
    throw takeEntryRefusalOf(err, { bookWide: true });
  }
  /* A bulk include's slugs, and a merge's or split's members': a drop journal one still owes (an
     exclude whose record step failed) rolls forward and writes `excluded: true`, so it settles
     BEFORE the write or its replay at the next render would re-exclude the chapter. A bulk include
     turns the chapter back on; a merge or split keeps the first member's (the source's) uuid, which
     the journal finds its chapter by, so the regrouped chapter would be excluded in its place. The
     exclude plan names no slug (`audioOps` is empty), and a chapter with no audio gives a merge
     none, so the loop below never reaches them. Replay only: no migration. */
  if (includeIds.length > 0 || regroupedIds.length > 0) {
    const current = await readStateForChange(bookDir);
    const ids = new Set([...includeIds, ...regroupedIds]);
    for (const c of current?.chapters ?? []) {
      if (ids.has(c.id)) await reconcileSlugForBookWideEntry(book, c.slug, { migrate: false });
    }
  }
  /* A replayed journal can change the R8-7 presence set (a landed take, a restored drop), and the
     closure plans against the settled disk: plan again, or one request trips the plan-changed 500. */
  const planned = await buildPlan(first.pairing);
  const { plan } = planned;
  if (!plan) return { pairing: planned.pairing, settled: null, editsHidden: planned.editsHidden };
  const planSlugs = [...new Set([...plan.from, ...plan.to, ...plan.drop, ...plan.clearStalePrevious])].sort();
  const dropSlugs = new Set(plan.drop);
  for (const slug of planSlugs) {
    await reconcileSlugForBookWideEntry(book, slug, { promote: !dropSlugs.has(slug) });
  }
  /* Ids for every chapter with a take, not only the planned ones. State is read fresh: step 0's
     own settling can have stamped a chapter. */
  const afterState = await readStateForChange(bookDir);
  const chapterSlugs = (afterState?.chapters ?? []).map((c) => c.slug);
  const withTakes = slugsWithTakesOf(bookDir, afterState?.chapters ?? []);
  for (const slug of chapterSlugs) {
    if (!withTakes.has(slug)) continue;
    try {
      await ensureTakeIdentity(book, slug);
    } catch (err) {
      console.warn(`[chapters-restructure] ${slug}: a take id could not be minted:`, err);
      throw takeEntryRefusalOf(err, { bookWide: true });
    }
  }
  /* Read from disk now, after everything step 0 changed. */
  const root = audioDir(bookDir);
  const reads = new Map<string, SlugRead>();
  for (const slug of planSlugs) {
    reads.set(slug, {
      takeId: await readTakeIdOf(livePartPath(root, slug, 'segments')),
      prevTakeId: await readTakeIdOf(previousPartPath(root, slug, 'segments')),
      onlyCopy: !chapterAudioExists(root, slug) && hasPreviousAudio(root, slug),
    });
  }
  return { pairing: planned.pairing, settled: { plan, reads } };
}

/** #6856 -- the state a chapter change builds on: never an older copy of a file
    that is only hidden. Throws `StateFileHiddenError`. */
const readStateForChange = (bookDir: string): Promise<BookStateJson | null> =>
  readBookStateOrThrow(bookDir, readCurrentStateJson);

/** #6856 -- a kept journal: going on would leave the sentences on the chapter ids
    of two changes ago for good. */
function pendingJournalResponse(err: PendingRestructureJournalError): { status: number; body: unknown } {
  return { status: 409, body: { error: err.message, code: 'restructure_pending' } };
}

/** The route's answer for a refused step 0. `error` is the sentence (the app shows it as is); `code` is the machine name. */
function takeRefusalResponse(err: TakeEntryRefusal): { status: number; body: unknown } {
  return err.status === 409
    ? { status: 409, body: { error: err.sentence, code: 'take_repair_pending' } }
    : { status: 500, body: { error: err.sentence } };
}

/** Shared "load → transform → write" body. Runs INSIDE the route's `withBookOp`
    (the lock is taken at the handler, one level only), then takes the
    restructure gate and main's per-book `book` lock itself (#3594), in the
    order book-op -> gate -> book. Writes manuscript-hints.json (#3703) +
    state.json + manuscript-edits.json, replaces the in-memory ManuscriptRecord (new chapterHints),
    applies audio ops, clears the analysis cache. `advisoryValid` is false when
    the manuscript changed since `prepareRestructure` parsed it: the advisory
    title flags (and a route's own parse) are then dropped silently -- they only
    tune "Chapter N" renumbering -- and the restructure still succeeds. */
async function applyRestructure(
  book: BookHandle,
  prep: RestructurePrep,
  transform: RestructureTransform,
  /* Every operation but exclude/include refuses a mispaired book up front. Rename
     and refresh-titles rewrite the very titles the pairing check reads, so they
     would hide the mispairing from the next merge (#3791); merge, split and
     reorder no longer title-check in the transform once the sentence check has
     judged the book (#3837). Exclude/include is never refused on a toggle; see
     the write rule in `applyRestructureClaimed`. */
  opKind: 'restructure' | 'exclude' = 'restructure',
  /* #3506 -- the OLD ids of the chapters whose content the op regroups (merge,
     split): their analysis records are reset, not carried. */
  resetOldIds: readonly number[] = [],
  /* The ids a bulk include turns back on; their slugs' drop journals settle in step 0. */
  includeIds: readonly number[] = [],
): Promise<{
  status: number;
  body: unknown;
}> {
  /* #3774 -- refuse while ANY long job is registered for the book, FIRST: a
     restructure renumbers slugs and rewrites or deletes chapter audio, and a
     render still finalizing would write its take to a stale slug. `runBookJob`
     registers its token inside `withBookOp`, so this check cannot race a
     registration. Every `BookJobKind` counts (analysis included); the gate
     claim below stays for the synchronous analysis-start exclusion. A bulk
     include is NOT exempt: its prune pass drops a chapter with no sentences
     and an empty body and renumbers the rest, moving audio. */
  const busyKinds = bookJobKinds(book.bookId);
  if (busyKinds.length > 0) {
    return {
      status: 409,
      body: { error: busySentence(busyKinds, 'restructure'), code: 'book_busy' },
    };
  }

  const manuscriptId = book.state.manuscriptId;
  if (!manuscriptId) {
    return {
      status: 400,
      body: { error: 'Book has no manuscript id — cannot restructure.' },
    };
  }

  /* An analysis job's terminal persist rewrites manuscript-edits.json from
     the chapter structure it analysed, which would undo this remap — so a
     restructure is refused while one is registered for the book. Claimed
     synchronously with the check, inside book-op and before the book lock, and
     held to the end so a job cannot start under it
     (workspace/restructure-gate.ts). Lock order: book-op -> gate -> book. */
  if (!beginRestructure(manuscriptId)) {
    return {
      status: 409,
      body: {
        error: 'Analysis is running on this book. Pause it or wait for it to finish, then change the chapters.',
        code: 'analysis_running',
      },
    };
  }
  try {
    /* Step 0 (R8-3): settle every slug the plan names BEFORE the closure, outside `book`. Lock
       order: book-op -> gate, then `book` is taken and released inside it, then again below. */
    let step0: Step0Outcome;
    try {
      step0 = await settleRestructureSlugs(book, prep, manuscriptId, transform, opKind, includeIds, resetOldIds);
    } catch (err) {
      if (err instanceof TakeEntryRefusal) return takeRefusalResponse(err);
      if (err instanceof PendingRestructureJournalError) return pendingJournalResponse(err);
      throw err;
    }
    return await withBookLock(book.bookId, () =>
      applyRestructureClaimed(book, prep, manuscriptId, transform, opKind, resetOldIds, step0),
    );
  } catch (err) {
    if (err instanceof StateFileHiddenError) {
      return { status: 409, body: { error: err.message, code: 'state_unreadable' } };
    }
    if (err instanceof SentencesHiddenError) {
      return { status: 409, body: { error: err.message, code: 'sentences_unreadable' } };
    }
    throw err;
  } finally {
    endRestructure(manuscriptId);
  }
}

async function applyRestructureClaimed(
  book: BookHandle,
  prep: RestructurePrep,
  manuscriptId: string,
  transform: RestructureTransform,
  opKind: 'restructure' | 'exclude',
  resetOldIds: readonly number[],
  step0: Step0Outcome,
): Promise<{
  status: number;
  body: unknown;
}> {
  const { bookDir } = book;
  let { state } = book;
  /* Redoes the edits rewrite of an interrupted earlier restructure (#4227). It must
     precede the pairing check and the closure's sha backstop (judgeParsePairing,
     the edits-sha 409 check), because it rewrites the file they read. Lock nesting:
     book-op -> gate -> book -> state-json. */
  if ((await replayRestructureEditsJournal(book.bookDir, book.bookId)) === 'kept') {
    return pendingJournalResponse(new PendingRestructureJournalError());
  }
  /* PR #3714 review passes 4-5 -- the record is the current one for the
     manuscript the LOCKED state names (`manuscriptId` is `book.state`'s, resolved
     under book-op), never the one `prepareRestructure` hydrated: an op this one
     queued behind may have replaced the store entry (reparse / replace-manuscript
     `putManuscript`) or the whole book (a bundle overwrite, possibly under a NEW
     manuscriptId; the prepared record belongs to the old one). The new
     chapter list is built from these hints, so a stale record rewrites
     `state.chapters` from another manuscript. The store answers when warm; a
     cold one (the overwrite drops the entries it replaced) hydrates here, under
     the lock. */
  const record = await getOrHydrateManuscript(manuscriptId);
  if (!record) return { status: 404, body: { error: 'Manuscript not found on disk.' } };
  const advisoryValid = sameFingerprint(
    prep.fingerprint,
    await manuscriptFingerprint(bookDir, state.manuscriptFile),
  );
  const legacyParse = advisoryValid ? prep.legacyParse : null;

  /* #3837 -- the parse-fallback pairing check, here under `book` and never
     inside the state-json leaf below (A6). */
  const pairing = step0.pairing !== undefined ? step0.pairing : await judgeParsePairing(bookDir, record);

  /* #3700 -- state.json is read, transformed and rewritten as one span under
     the per-book state-json lock (leaf: nothing inside takes another lock; this
     function already runs inside the book lock, which is OUTSIDE it), and the
     read is FRESH from disk rather than the resolve-time snapshot, so a
     sibling chapter render's stamp can't be reverted by the renumbered state. */
  /* The rollback window's journal, once written; `restored` when its hints are back. */
  let windowJournal: { path: string; restored: boolean } | null = null;
  /* #7120 -- the ledger lock is held around the leaf, never taken inside it. */
  const outcome = await withLedgerLock(book.bookId, () => withStateJsonLock(stateJsonPath(bookDir), async () => {
    // Legacy book: chapters imported before titleSynthesized existed carry no
    // flag. Recognise the app-made ones against a fresh parse (#3628) so every
    // operation below renumbers them like a freshly imported book's.
    /* PR #3714 review pass 4 -- a read failure is the curated, path-free
       BookStateUnreadableError; the route answers its message verbatim. */
    const freshState = await readStateForChange(bookDir);
    /* #3700 review pass 2 -- absent: the book was deleted or moved out of
       process after it was resolved. Writing the stale snapshot back would resurrect
       it; refuse and write nothing. */
    if (!freshState) return { early: { status: 404, body: { error: 'Book not found.' } } };

    // Read current sentences from manuscript-edits.json (may be empty/missing
    // for a fresh book -- that's fine, transform handles it; a book that has
    // sentences is refused below). Each transform
    // requires sentences for split when it needs to locate the body offset.
    const editsPath = manuscriptEditsJsonPath(bookDir);
    const editsRead = await readEditsOnRecheck(bookDir);
    /* #6912 -- before the pairing backstop, so a hidden file is named as what it is. */
    if (step0.editsHidden || (editsRead.kind === 'absent' && (await hasSentencesToLose(bookDir, freshState)))) {
      throw new SentencesHiddenError();
    }
    /* The same outcomes `readJson` gave here before: absent is null, and a
       corrupt or unreadable file throws its own error. Ahead of the backstop, so a held file
       is not answered "re-parse" (#6912). */
    if (editsRead.kind === 'corrupt' || editsRead.kind === 'unreadable') throw editsRead.error;
    /* #6912 -- a file that came or went since the check was hidden: the backstop below would call
       that an out-of-date chapter list and tell the user to re-parse. */
    if (
      (pairing?.mode === 'main' && pairing.editsUnread) ||
      (pairing?.mode === 'checked' && judgedWithoutEdits(pairing) !== (editsRead.kind === 'absent'))
    ) {
      throw new SentencesHiddenError();
    }

    /* #3837 -- the check judged the state and edits it read before this leaf.
       Every writer of either takes `book` or runs only under `book-op`, both held
       here, so this is expected never to fire: a fail-closed backstop that keeps
       the check's inputs exactly the transform's. */
    if (
      pairing?.mode === 'checked' &&
      !(
        freshState.manuscriptId === pairing.manuscriptId &&
        freshState.chapters.length === pairing.chapterIds.length &&
        freshState.chapters.every((c, i) => c.id === pairing.chapterIds[i]) &&
        freshState.sentencesPredateChapters !== true &&
        editsRead.kind === pairing.editsKind &&
        (editsRead.kind !== 'ok' || editsRead.sha256 === pairing.editsSha)
      )
    ) {
      console.warn(`[chapters-restructure] ${manuscriptId}: pairing inputs changed under the book lock`);
      const e = new HintsOutOfSyncError();
      return { early: { status: 409, body: { error: e.message, code: e.code } } };
    }
    const edits =
      editsRead.kind === 'ok'
        ? (editsRead.value as {
            sentences?: RestructureSentence[];
            mergedAwayKeys?: string[];
            emptiedChapterIds?: unknown;
          } | null)
        : null;
    const sentences = edits?.sentences ?? [];
    const emptied = emptiedChapterIds(edits); // #5319 -- a malformed mark throws before any write
    /* #4227 -- the manuscript slice token of the edits this request read: after its own
       replay, before its own rewrite. A client compares it with the token it learned at
       its last read; a difference means the edits moved under it (a replay in this
       request, or the boot sweep's before it) and its copy still has the old keys. The
       salt is the one GET /state uses (the locked state's manuscriptId and editEpoch). */
    const editsRevisionBefore = sliceRevision(
      'manuscript',
      (edits as Record<string, unknown> | null) ?? null,
      { manuscriptId: freshState.manuscriptId, editEpoch: freshState.editEpoch },
    );

    state = legacyParse
      ? backfillTitleSynthesized(freshState, legacyParse.titles, legacyParse.flags)
      : freshState;
    // Align hint titles with state.json's user-facing chapter titles.
    // The parser-derived hint titles can diverge (e.g. when state.json
    // captures a more refined title from a later parser-version refresh,
    // or the user has renamed chapters inline). State titles are the
    // source of truth for slugs and display; hints contribute the body
    // text only. `excluded` follows state too: a drop replay writes it there,
    // and the transform reads it from the hint.
    const alignedHints = record.chapterHints.map((h) => {
      const sc = state.chapters.find((c) => c.id === h.id);
      return sc ? { ...h, title: sc.title, excluded: sc.excluded ? true : undefined } : h;
    });

    /* srv-35 -- ensure the OLD chapters carry uuids before the transform so
       buildNewStateChapters can inherit them by identity (a book that has
       never been written since the upgrade has none yet). The result.state
       is persisted below, so this also migrates the book. */
    ensureChapterUuids(state);

    /* Plan 286 -- captured before transform(...) in case the transform
       mutates `state` in place. */
    const oldChapters = state.chapters.map((c) => ({ ...c }));

    /* #3828 -- the chapter count of the parse the hints' `parseIndex` values index
       into: remembered by the record once a restructure has persisted it, else
       (hints still an unrestructured parse, every one stamped) the hint count
       now. Taken before the transform, which merges and splits. */
    const parseChapterCount =
      record.parseChapterCount ??
      (record.chapterHints.length > 0 && record.chapterHints.every((h) => h.parseIndex !== undefined)
        ? record.chapterHints.length
        : undefined);

    /* Whether a parse-fallback record's bodies are known not to pair with state
       (#3791, #3837). Checked mode: the sentence check's verdict (evidence-less
       positions title-checked). Main mode: today's positional title check, read
       here because the transform may rewrite `state`. A persisted record, or one
       built alongside state.json in this process, is never mispaired. */
    const hintsMispaired =
      pairing === null
        ? false
        : pairing.mode === 'checked'
          ? !pairing.paired
          : record.parseTitles !== undefined && !parseTitlesPairWithState(state, record.parseTitles);
    /* Nothing is written yet: the refusal is the same 409 the transforms' own
       count/id assert answers. */
    if (opKind !== 'exclude' && hintsMispaired) {
      return { early: { status: 409, body: hintsRefusalBody(mispairedError(pairing)) } };
    }
    /* #3837 fix round 1 (owner round 9) -- a parse-fallback record whose ids do
       not pair with state's (split drift, a pre-#3703 merge or split). Read before
       the transform: exclude's prune keeps only the hints whose ids survive, which
       can leave hints and state the same length afterwards. */
    let parseCountIdFails = false;
    if (record.hintsSource === 'parse') {
      try {
        assertHintsPairWithState(state, record.chapterHints);
      } catch {
        parseCountIdFails = true;
      }
    }
    let result: RestructureResult;
    try {
      result = transform(
        state,
        alignedHints,
        sentences,
        advisoryValid,
        /* Main mode only: in checked mode the check already applied the title
           rule where it applies, and the transform's assert keeps count/id. */
        pairing?.mode === 'main' ? record.parseTitles : undefined,
        record.hintsSource,
        parseChapterCount,
        /* Fresh, after step 0's settling (R8-7). */
        slugsWithTakesOf(bookDir, state.chapters),
      );
    } catch (e) {
      /* #3791 -- nothing is written: this is before the hints/state/edits writes. */
      if (e instanceof HintsOutOfSyncError) {
        return { early: { status: 409, body: { error: e.message, code: e.code } } };
      }
      return {
        early: {
          status: 400,
          body: { error: (e as Error).message || 'Invalid restructure operation.' },
        },
      };
    }

    /* R8-3 -- the closure rebuilt the slug plan from its fresh read. Step 0 settled the slugs
       of ITS plan; a different plan (a title refresh landed in the gap) names slugs nobody
       settled, so the restructure fails before it writes anything and a retry re-plans. */
    if (step0.settled === null || !samePlan(step0.settled.plan, slugPlanOf(result, oldChapters))) {
      console.warn(`[chapters-restructure] ${manuscriptId}: the slug plan changed after step 0`);
      return { early: { status: 500, body: { error: RESTRUCTURE_PLAN_CHANGED_ERROR } } };
    }

    /* #3837, round 8 decision 2 -- exclude/include. A toggle (the chapter count
       is unchanged) moves no id or uuid, so it writes no hints file for any
       record: a persisted entry still validates, and a parse book stays one, so a
       mispairing is never laundered into `persisted`. A prune (an empty chapter
       dropped and the rest renumbered) decides "empty" from the hint bodies, so
       on a parse book whose bodies do not pair it can drop the wrong chapter,
       and its result could be persisted as if they did. It is refused, with
       nothing written, unless the book pairs: count/id (owner round 9) and then
       the sentence check, or the title rule where the check cannot run. */
    const excludeToggle = opKind === 'exclude' && result.state.chapters.length === oldChapters.length;
    if (opKind === 'exclude' && !excludeToggle && (parseCountIdFails || hintsMispaired)) {
      return { early: { status: 409, body: hintsRefusalBody(mispairedError(pairing)) } };
    }

    /* #3703 -- persist the restructured bodies so a restart does not rebuild
       them from a manuscript that knows nothing about this restructure. Hints
       FIRST, state.json second: if this write fails the restructure answers 500
       having changed nothing on disk. The file keeps the entry for the structure
       state.json holds NOW next to the new one, so if the state.json write then
       fails, a reader still finds the entry matching the state that landed
       (staleness is checked per entry, by uuid sequence) -- never a body on the
       wrong chapter and never a fresh parse against a restructured state.json.
       The entry is stamped with the sha the record's bodies were PARSED from
       (`record.sourceSha256`), never the file's sha now: a manuscript edited
       since the record was cached would otherwise carry the old bodies under
       the new file's sha, and a restart would trust them. A record with no sha,
       or one that no longer matches the file (or whose file is gone, so the
       book cannot hydrate after a restart anyway), has no entry worth writing:
       the file is removed (best-effort, once the state.json write has landed)
       and the restructure proceeds. */
    let diskSha256: string | null = null;
    try {
      diskSha256 = sha256Hex(await readFile(join(bookDir, safeSegment(state.manuscriptFile))));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const sourceSha256 = record.sourceSha256;
    const bodiesCurrent = sourceSha256 !== undefined && sourceSha256 === diskSha256;
    if (!bodiesCurrent) {
      console.warn(
        `[chapters-restructure] ${manuscriptId}: chapter bodies are not from the manuscript on disk; skipping manuscript-hints.json`,
      );
    }
    /* A book whose state.json chapters never matched the parse (e.g. 2 chapters
       against a 3-chapter manuscript) has no coherent id pairing to persist, and
       the restructure itself is still valid -- skip rather than fail it. Only an
       exclude/include toggle, rename and refresh-titles get here with such a
       book: they hand the hints back unchanged (so the counts still differ, or,
       at the same count with ids that do not pair, `parseCountIdFails` skips the
       write -- #3953); a prune on it was refused above. Merge, split and reorder
       rebuild state from the hints and refuse it with a 409 before this point
       (#3791). A mispaired book (`hintsMispaired`) reaches here only through an
       exclude/include toggle, which writes nothing (above): every other
       operation refused it. A file written here persists whatever pairing the
       in-memory record already had: a pre-upgrade restructure the check let
       through is not repaired (#3837 round 7). */
    const aligned = result.hints.length === result.state.chapters.length;
    if (bodiesCurrent && !aligned) {
      console.warn(`[chapters-restructure] ${manuscriptId}: hints/state chapter counts differ; skipping manuscript-hints.json`);
    }
    const hintsWritten =
      bodiesCurrent && aligned && !hintsMispaired && !excludeToggle && !parseCountIdFails;
    /* The relabel journal (spec Restructure, write order): built from step 0's reads and the plan
       the assertion above proved equal, and written BEFORE the hints, carrying the hints' prior
       text so a failed state write can put them back. A plain file write: this span is the
       `state-json` leaf, and nothing inside it takes another lock. */
    const relabelJournal = buildRelabelJournal(
      bookDir,
      result,
      step0.settled,
      hintsWritten ? await readHintsPrior(bookDir) : null,
    );

    // Write order: relabel journal -> manuscript-hints.json -> edits journal -> state.json
    // (rotating backup, stamped with `relabelJid` in the same atomic write) ->
    // the same state again to `.bak.1` (#6929, best-effort) -> manuscript-edits.json ->
    // edits journal cleared -> that copy once more if it failed -> in-memory hints -> relabel cursor
    // `state-landed` and its roll-forward (the audio) -> analysis cache.
    // The relabel journal's rollback window is the journal plus the hints: a failed state write
    // restores the hints and removes the journal; once state.json has landed it only rolls forward.
    // An interrupted restructure (a crash, or the edits write throwing) leaves the
    // journal. The next restructure of the book, the next analysis run's registration (`runBookJob`), or the next server start, replays
    // it and redoes the edits rewrite (#4227, workspace/restructure-edits-journal.ts),
    // then rebuilds the analysis cache with the chapter-key remap the journal
    // carries (#3506). The in-memory record, audio ops and pending reconcile after
    // an interruption are NOT recovered by it (spec N16).
    // #3506 — the cache remap (old -> new ids by uuid, and the new ids to reset)
    // is computed here, before the journal, so the journal can carry it. The
    // second half of a split has no old id; it is the chapter whose uuid no old
    // chapter holds.
    const idMap = chapterIdMapByUuid(oldChapters, result.state.chapters);
    const oldUuids = new Set(oldChapters.map((c) => c.uuid));
    const resetNewIds = new Set([
      ...resetOldIds.flatMap((id) => idMap.get(id) ?? []),
      ...result.state.chapters.filter((c) => !oldUuids.has(c.uuid)).map((c) => c.id),
    ]);
    // #3506 pass 2 — stamped into the cache with the remap below, so a journal
    // left behind by a failed clear does not remap that cache a second time.
    const remapNonce = randomUUID();
    // #3507 — the edits carry no `[]` take, so a no-text chapter's key follows its chapter (by uuid).
    const carryNoText = restructureIdMapByUuid(oldChapters, result.state.chapters, result.mergedSources);
    let stateLanded = false;
    /* #7120 -- the saved script-review suggestions of the chapters that change. */
    let carry: LedgerCarry | null | undefined = null;
    const change = {
      manuscriptId,
      idMap,
      remap: result.remap,
      oldSentences: sentences,
      newSentences: result.sentences,
    };
    let suggestionsHeld = false;
    let suggestionsRemoved = 0;
    /* The state whose copy to `.bak.1` failed and is owed one more try (#6929). */
    let missedCopy: Parameters<typeof saveMatchingStateCopy>[1] | null = null;
    try {
      if (relabelJournal) {
        windowJournal = { path: await writeRelabelJournal(audioDir(bookDir), relabelJournal), restored: false };
      }
      if (hintsWritten) {
        /* An unreadable previous file just means no previous entry to keep. */
        const previousFile = await readManuscriptHints(bookDir).catch(() => null);
        await writeManuscriptHints(
          bookDir,
          composeHintsFile(
            buildHintsEntry({
              manuscriptId,
              manuscriptFile: state.manuscriptFile,
              sourceSha256,
              hints: result.hints,
              parseChapterCount,
              stateChapters: result.state.chapters,
            }),
            previousFile,
            { manuscriptId, manuscriptFile: state.manuscriptFile, chapters: oldChapters },
            sourceSha256,
          ),
        );
      }

      if (editsRead.kind === 'ok') {
        await writeRestructureEditsJournal(bookDir, {
          editsSha256: editsRead.sha256,
          chapters: result.state.chapters.map((c) => ({ id: c.id, uuid: c.uuid! })),
          remap: result.remap,
          carryNoText,
          cacheRemap: { idMap: [...idMap], resetNewIds: [...resetNewIds] },
          nonce: remapNonce,
        });
      }
      const landed = {
        ...result.state,
        language: result.state.language ?? null,
        ...(relabelJournal ? { relabelJid: relabelJournal.jid } : {}),
      };
      carry = await planLedgerCarry(bookDir, change);
      if (carry) {
        await carry.hold();
        suggestionsHeld = true;
      }
      await writeStateJsonAtomic(stateJsonPath(bookDir), landed);
      stateLanded = true;
      /* #6929 -- before the sentences: a stop between the two must not leave `.bak.1` on the
         old chapter list beside new sentences. */
      if (!(await saveMatchingStateCopy(stateJsonPath(bookDir), landed))) missedCopy = landed;
    } catch (err) {
      /* The state write (or a write before it) failed: restore the hints, as today a failed state
         write answers having changed nothing the restructure wrote. The journal's own unlink takes
         `book`, which this `state-json` leaf must not (book -> state-json is the order), so it
         runs after the span, in the `.catch` below. A hints restore that fails leaves both, and
         the next `reconcileBook` re-runs the rollback. */
      if (suggestionsHeld && !stateLanded) {
        await carry!.restore().catch((restoreErr) => {
          console.error('[chapters-restructure] the script-review suggestions could not be put back', restoreErr);
        });
      }
      if (windowJournal && !stateLanded) {
        try {
          if (relabelJournal?.hintsPrior) await restoreHintsPrior(bookDir, relabelJournal.hintsPrior);
          windowJournal.restored = true;
        } catch (restoreErr) {
          console.error('[chapters-restructure] the hints could not be restored; the relabel journal stays:', restoreErr);
        }
      }
      throw err;
    }
    /* A stale record means the manuscript on disk changed, so the kept entry
       does not validate against its sha today. The order is load-bearing: if the
       edit is reverted before a restart the kept entry validates again, and
       removing it before a failed state write would lose the structure that
       landed (#3703). Best-effort. */
    if (!bodiesCurrent) {
      await removeManuscriptHints(bookDir).catch((err) => {
        console.warn(`[chapters-restructure] ${manuscriptId}: could not remove manuscript-hints.json`, err);
      });
    }
    /* #3400 -- merged-away tombstones ride along (the client's save after the
       remap applies the same rule), so a restructure no longer wipes them. */
    /* State has landed: from here the restructure only rolls forward (#4324). A failed edits write is
       parked, not thrown, so the state that landed is not reported as a closure failure; the edits
       journal stays (it is what #4227's replay redoes) and the error rethrows after the remaining
       writes. */
    let editsParked: { error: unknown } | null = null;
    try {
      /* #6912 -- a book without an edits file stays without one, so a sign that missed can never
         put an empty list over sentences that were only hidden. */
      if (editsRead.kind === 'ok') {
        const carriedEmptied = carryEmptiedChapterIds(emptied, result.sentences, carryNoText); // #5319
        await writeJsonAtomic(editsPath, {
          sentences: result.sentences,
          ...(edits?.mergedAwayKeys
            ? { mergedAwayKeys: carryMergedAwayKeys(edits.mergedAwayKeys, result.remap) }
            : {}),
          ...(carriedEmptied ? { emptiedChapterIds: carriedEmptied } : {}),
        });
      }
      await clearRestructureEditsJournal(bookDir);
    } catch (e) {
      console.error('[chapters-restructure] the edits write failed after state landed; the edits journal stays', e);
      editsParked = { error: e };
    }
    /* #7120 -- only beside sentences that carry the new numbers. A parked edits write leaves the
       held suggestions out: its replay may never run, and they would then name other lines. */
    /* A ledger the first read did not find is read once more, without waiting: one that was only
       hidden must not keep the old numbers. The change has landed, so a failure here is logged. */
    if (carry === undefined) {
      try {
        carry = await planLedgerCarry(bookDir, change);
        await carry?.hold();
      } catch (e) {
        console.error('[chapters-restructure] the script-review suggestions could not be read again', e);
      }
    }
    if (carry && !editsParked) {
      try {
        await carry.land();
        suggestionsRemoved = carry.dropped;
      } catch (e) {
        console.error('[chapters-restructure] the script-review suggestions were not carried over', e);
        suggestionsRemoved = carry.held;
      }
    }
    /* #6929 -- after a parked edits write too: the new list is what the replay needs. */
    if (missedCopy) {
      await saveMatchingStateCopy(stateJsonPath(bookDir), missedCopy, { retry: false });
    }
    return {
      early: null,
      editsParked,
      result,
      editsPath,
      oldChapters,
      hintsWritten,
      parseChapterCount,
      editsRevisionBefore,
      idMap,
      resetNewIds,
      remapNonce,
      carryNoText,
      relabelJournal,
      suggestionsRemoved,
    };
  })).catch(async (err: unknown) => {
    /* A failed state write: with the hints back, the journal goes, here under `book` (held by the
       caller; outside the `state-json` leaf, so no lock is taken out of order). Last, so a crash
       before it re-runs the rollback. */
    if (windowJournal?.restored) {
      await unlinkTakeJournal(book, windowJournal.path).catch((unlinkErr) => {
        console.error('[chapters-restructure] the relabel journal could not be removed; reconcile will:', unlinkErr);
      });
    }
    throw err;
  });
  if (outcome.early) return outcome.early;
  const {
    editsParked,
    result,
    editsPath,
    oldChapters,
    hintsWritten,
    parseChapterCount,
    editsRevisionBefore,
    idMap,
    resetNewIds,
    remapNonce,
    carryNoText,
    relabelJournal,
    suggestionsRemoved,
  } = outcome;

  // Update in-memory ManuscriptRecord so the next analysis/generation
  // pick up the new structure without a server restart.
  /* Replace the record, never mutate it in place: a cold hydrate still parsing
     checks the store's per-id version before it caches, and only `putManuscript`
     moves that (#3703). The spread keeps `sourceSha256` and every other field. */
  /* Once the file is written these hints are what a restart hydrates, so the
     record is `persisted` and no longer carries the parser's raw titles. */
  const { parseTitles: _parseTitles, ...recordRest } = record;
  const originCount = parseChapterCount !== undefined ? { parseChapterCount } : {};
  /* The deferred rethrow (CLAUDE.md): every failure after state landed is parked, the remaining
     writes still run, and the first parked error surfaces last. */
  const parked: unknown[] = editsParked ? [editsParked.error] : [];
  let audioParked = false;
  try {
    putManuscript(
      hintsWritten
        ? { ...recordRest, chapterHints: result.hints, hintsSource: 'persisted', ...originCount }
        : { ...record, chapterHints: result.hints, ...originCount },
    );
  } catch (e) {
    console.error('[chapters-restructure] the in-memory manuscript record was not replaced', e);
    parked.push(e);
  }

  /* The audio: the journal's cursor moves to `state-landed`, then `runRelabelForward` runs its
     groups (stage, drop, clear-stale-previous, land, metadata, cleanup). Under book-op -> gate ->
     `book` as the old slug rewrite was; the journal's unlink at `cleanup` re-takes `book`, which
     is re-entrant here. A failure leaves the journal at its last completed group for the next
     `reconcileBook`. A move-step failure (any code) is `audioParked`: the answer is one fixed
     sentence and the background retries run; any other failure is parked and rethrown. */
  let audioSummary: { lost: RelabelPartRef[]; unreadable: RelabelPartRef[] } = { lost: [], unreadable: [] };
  if (relabelJournal) {
    try {
      const landed: RelabelJournal = { ...relabelJournal, cursor: 'state-landed' };
      await writeRelabelJournal(audioDir(bookDir), landed);
      audioSummary = await runRelabelForward(book, landed);
    } catch (e) {
      console.error('[chapters-restructure] the audio relabel did not finish; its journal is left for reconcile', e);
      if (classifyReplayFailure(e) === 'move') audioParked = true;
      else parked.push(e);
    }
  }

  /* Plan 286 / #3704 — a renamed or renumbered chapter's pending entry moves to its new id when the relabel plan stages
     its previous take (R6-9: read from the plan, landed or not); every other touched chapter's entry no longer pairs with the live take and is
     dropped. Best-effort: logged, never in a response (the six handlers
     return raw messages, so a lock-key path must not reach them). A deliberate
     swallow of LockAcquisitionTimeoutError (CLAUDE.md swallow list). An entry
     that survives a failed drop is NOT left to act on whichever chapter now
     holds its id: a server-recorded entry carries the chapter's uuid +
     audioRenderedAt and revisions-store's entryMatchesChapter refuses it
     (revision_not_found) once the chapter at that id differs (#3400). A legacy
     client-written entry has no stamps and is not covered. */
  try {
    const moves = pendingMovesAfterRestructure(oldChapters, relabelJournal?.stage ?? []);
    const planDrops = pendingDropsFromPlan(oldChapters, [
      ...(relabelJournal?.drop.map((d) => d.slug) ?? []),
      ...(relabelJournal?.clearStalePrevious ?? []),
    ]);
    const touched = [
      ...new Set([...touchedChapterIds(oldChapters, result.state.chapters, result.audioOps), ...planDrops]),
    ].sort((x, y) => x - y);
    if (touched.length > 0) await reconcilePendingAfterRestructure(bookDir, result.state.chapters, touched, moves);
  } catch (e) {
    console.error('[chapters-restructure] could not reconcile A/B review entries', e);
  }

  // Plan 70c — re-derive the analysis cache from the sentences just written to
  // manuscript-edits.json (#6912: not re-read, a hidden file would empty it) so subsequent generation runs still find
  // sentences keyed by the new chapter ids. Earlier code wiped the
  // cache outright, which made every post-restructure Generate halt
  // with "No analysed sentences cached for this book."
  // Plan 287 — 'replace': ids are renumbered, so the takes are rebuilt whole.
  // #3506 — the other chapter-keyed records (failures, chapterCast, durations,
  // pending set) are remapped to each chapter's new id, paired by uuid, in the
  // same cache write (the maps are computed above, before the edits journal),
  // which also stamps the journal's nonce so a leftover journal's replay skips
  // the whole rebuild (takes and remap). An analysis run consumes a leftover
  // journal when it registers, before its first cache write (book-jobs.ts).
  // A merged chapter and both halves of a split are reset instead and marked
  // pending, so analysis re-attributes them; their take stays stitched until
  // then (`restructureResetChapterIds`). Except a merge survivor whose members
  // are all no-text (#3507): it has nothing to attribute, so it is not reset.
  // Plan 290 — called with the result state, which carries the stale-evidence
  // marker forward: while it is set the cache is cleared instead of rebuilt.
  // #3507 — `carryNoText` (computed with the journal) keeps a no-text chapter's `[]` take under its new id.
  /* A parked edits write skips the rebuild: the cache is left as it is, matching the edits file,
     which still holds the old sentences (the edits journal's replay rebuilds both). */
  if (!editsParked) {
    await refreshCacheFromEdits(result.state, editsPath, {
      mode: 'replace',
      edits: { sentences: result.sentences },
      carryNoText,
      remap: { idMap, resetNewIds, nonce: remapNonce },
    }).catch((e) => {
      console.error('[chapters-restructure] cache rebuild failed', e);
    });
  }

  // #3506 — a paused or halted subset run's snapshot lists chapters by their old
  // ids; drop it (the pending set now drives re-analysis). Best-effort.
  await deleteSubsetAnalysisState(bookDir).catch((e) => {
    console.error('[chapters-restructure] could not drop the subset analysis snapshot', e);
  });

  if (audioParked) {
    scheduleRelabelRetries(book.bookId);
    return { status: 500, body: { error: RESTRUCTURE_AUDIO_PENDING_SENTENCE } };
  }
  if (parked.length > 0) throw parked[0];

  return {
    status: 200,
    body: {
      chapters: result.state.chapters,
      sentenceRemap: result.remap,
      editsRevisionBefore,
      audioSummary, // { lost, unreadable }; not part of OpenAPI envelope — debug aid only
      // Non-fatal advisories: orphan recovery counts, prune-empty
      // counts, generic-title renumber counts. Empty array on clean ops.
      warnings:
        suggestionsRemoved === 0
          ? result.warnings
          : [
              ...result.warnings,
              `Removed ${suggestionsRemoved} script-review suggestion${suggestionsRemoved === 1 ? '' : 's'} that could not follow the chapter change.`,
            ],
    },
  };
}

chaptersRestructureRouter.post(
  '/:bookId/chapters/merge',
  async (req: Request, res: Response) => {
    const body = req.body as Partial<MergeOp>;
    if (!Array.isArray(body?.chapterIds)) {
      return res.status(400).json({ error: 'chapterIds (array) is required.' });
    }
    const op: MergeOp = {
      chapterIds: body.chapterIds,
      ...(typeof body.mergedTitle === 'string' ? { mergedTitle: body.mergedTitle } : {}),
    };
    try {
      const prep = await prepareRestructure(req.params.bookId);
      if ('early' in prep) return res.status(prep.early.status).json(prep.early.body);
      const result = await withBookOp(req.params.bookId, (book) =>
        applyRestructure(
          book,
          prep,
          (state, hints, sentences, _advisoryValid, parseTitles, _source, _count, takes) =>
            applyMerge(state, hints, sentences, op, parseTitles, takes),
          'restructure',
          op.chapterIds,
        ),
      );
      if (result === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      res.status(result.status).json(result.body);
    } catch (e) {
      console.error('[chapters-restructure] merge failed', e);
      res.status(500).json({
        error: requestFailureMessageFs(e, (e as Error).message || 'Merge failed.'),
      });
    }
  },
);

chaptersRestructureRouter.post(
  '/:bookId/chapters/split',
  async (req: Request, res: Response) => {
    const body = req.body as Partial<SplitOp>;
    if (typeof body?.chapterId !== 'number' || typeof body?.afterSentenceId !== 'number') {
      return res
        .status(400)
        .json({ error: 'chapterId (integer) and afterSentenceId (integer) are required.' });
    }
    const op: SplitOp = {
      chapterId: body.chapterId,
      afterSentenceId: body.afterSentenceId,
      ...(typeof body.newTitle === 'string' ? { newTitle: body.newTitle } : {}),
    };
    try {
      const prep = await prepareRestructure(req.params.bookId);
      if ('early' in prep) return res.status(prep.early.status).json(prep.early.body);
      const result = await withBookOp(req.params.bookId, (book) =>
        applyRestructure(
          book,
          prep,
          (state, hints, sentences, _advisoryValid, parseTitles, _source, _count, takes) =>
            applySplit(state, hints, sentences, op, parseTitles, takes),
          'restructure',
          [op.chapterId],
        ),
      );
      if (result === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      res.status(result.status).json(result.body);
    } catch (e) {
      console.error('[chapters-restructure] split failed', e);
      res.status(500).json({
        error: requestFailureMessageFs(e, (e as Error).message || 'Split failed.'),
      });
    }
  },
);

chaptersRestructureRouter.post(
  '/:bookId/chapters/refresh-titles',
  async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { useFirstLine?: boolean };
    const useFirstLine = body.useFirstLine !== false; // default true
    try {
      const prep = await prepareRestructure(req.params.bookId);
      if ('early' in prep) return res.status(prep.early.status).json(prep.early.body);
      const { bookDir, state } = prep.peeked;

      // Re-parse the manuscript from disk so we have authoritative titles
      // for the parser-aligned pass. Failure modes (missing file, parse
      // error) downgrade gracefully — we still run the first-line
      // promotion pass on the in-memory state. Like the legacy-title parse,
      // this is a two-span advisory: it ran against `prep.fingerprint`'s
      // manuscript, and is dropped inside the lock if that has changed.
      let parsedTitles: string[] = [];
      let parsedTitleSynthesized: boolean[] = [];
      let parsedBodies: string[] = [];
      const manuscriptPath = join(bookDir, state.manuscriptFile);
      if (existsSync(manuscriptPath)) {
        try {
          const buffer = await readFile(manuscriptPath);
          const parsed = await parseManuscript({
            buffer,
            fileName: state.manuscriptFile,
            sourcePath: manuscriptPath,
            // #4217: an implicit re-read parses with the version the book's stamp names.
            extractorVersion: extractorVersionOf(state),
          });
          parsedTitles = parsed.chapters.map((c) => c.title);
          parsedTitleSynthesized = parsed.chapters.map((c) => c.titleSynthesized === true);
          parsedBodies = parsed.chapters.map((c) => c.body);
        } catch (parseErr) {
          console.warn(
            `[chapters-restructure] refresh-titles: manuscript parse failed for ${state.bookId}:`,
            (parseErr as Error).message,
          );
        }
      }

      const result = await withBookOp(req.params.bookId, (book) =>
        applyRestructure(book, prep, (s, hints, sentences, advisoryValid, _parseTitles, hintsSource, parseChapterCount, takes) =>
          applyRefreshTitles(s, hints, sentences, {
            parsedTitles: advisoryValid ? parsedTitles : [],
            parsedTitleSynthesized: advisoryValid ? parsedTitleSynthesized : [],
            /* #3828 -- pairing through the hints (origin, or body for a file without origins) only where they are the book's own restructure:
               a never-restructured book keeps the positional pairing. */
            ...(hintsSource === 'persisted'
              ? { parsedBodies: advisoryValid ? parsedBodies : [], parseChapterCount }
              : {}),
            useFirstLine,
            looksLikeTitle,
            maxLen: MAX_SUBTITLE_LEN,
          }, takes),
        ),
      );
      if (result === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      res.status(result.status).json(result.body);
    } catch (e) {
      console.error('[chapters-restructure] refresh-titles failed', e);
      res.status(500).json({
        error: requestFailureMessageFs(e, (e as Error).message || 'Refresh chapter titles failed.'),
      });
    }
  },
);

chaptersRestructureRouter.post(
  '/:bookId/chapters/exclude',
  async (req: Request, res: Response) => {
    const body = req.body as Partial<ExcludeOp>;
    if (!Array.isArray(body?.chapterIds) || body.chapterIds.length === 0) {
      return res
        .status(400)
        .json({ error: 'chapterIds (non-empty array) is required.' });
    }
    if (typeof body.excluded !== 'boolean') {
      return res.status(400).json({ error: '`excluded` (boolean) is required.' });
    }
    const op: ExcludeOp = {
      chapterIds: body.chapterIds,
      excluded: body.excluded,
    };
    try {
      const prep = await prepareRestructure(req.params.bookId);
      if ('early' in prep) return res.status(prep.early.status).json(prep.early.body);
      const result = await withBookOp(req.params.bookId, (book) =>
        applyRestructure(
          book,
          prep,
          (state, hints, sentences, _advisoryValid, _parseTitles, _source, _count, takes) =>
            applyExclude(state, hints, sentences, op, takes),
          'exclude',
          [],
          op.excluded ? [] : op.chapterIds,
        ),
      );
      if (result === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      res.status(result.status).json(result.body);
    } catch (e) {
      console.error('[chapters-restructure] exclude failed', e);
      res.status(500).json({
        error: requestFailureMessageFs(e, (e as Error).message || 'Exclude failed.'),
      });
    }
  },
);

/* User-supplied rename. The route is intentionally a single-chapter
   POST under the restructure cluster (rather than a slice patch in PUT
   /:bookId/state) because it's the same persistence shape as exclude
   and benefits from the same per-book write lock against concurrent
   chapter-restructure ops. Returns the updated chapter envelope —
   mirrors the setChapterExcluded response shape, plus `titleOverridden`
   so the frontend can confirm the lock landed. */
chaptersRestructureRouter.post(
  '/:bookId/chapters/:chapterId/rename',
  async (req: Request, res: Response) => {
    const chapterId = Number.parseInt(req.params.chapterId, 10);
    if (!Number.isInteger(chapterId) || chapterId <= 0) {
      return res.status(400).json({ error: 'chapterId must be a positive integer.' });
    }
    const body = (req.body ?? {}) as { title?: unknown };
    if (typeof body.title !== 'string') {
      return res.status(400).json({ error: '`title` (string) is required.' });
    }
    const op: RenameOp = { chapterId, title: body.title };
    try {
      const prep = await prepareRestructure(req.params.bookId);
      if ('early' in prep) return res.status(prep.early.status).json(prep.early.body);
      const result = await withBookOp(req.params.bookId, (book) =>
        applyRestructure(book, prep, (state, hints, sentences, _advisoryValid, _parseTitles, _source, _count, takes) =>
          applyRename(state, hints, sentences, op, takes),
        ),
      );
      if (result === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      if (result.status !== 200) {
        // `applyRestructure` wraps applyRename's "Chapter X not found"
        // throw as a 400; remap to 404 for unknown chapter ids so the
        // route's HTTP semantics match the rest of the cluster.
        const body = result.body as { error?: string };
        if (result.status === 400 && /not found/i.test(body?.error ?? '')) {
          return res.status(404).json(body);
        }
        return res.status(result.status).json(result.body);
      }
      // Project the updated chapter into the setChapterExcluded-shaped
      // response envelope. Cheaper for the frontend than rehydrating
      // the whole chapter list when only one title moved.
      const chapters = (result.body as { chapters: BookStateJson['chapters'] }).chapters;
      const updated = chapters.find((c) => c.id === chapterId);
      if (!updated) {
        return res.status(500).json({ error: 'Updated chapter missing from response.' });
      }
      res.status(200).json({
        id: updated.id,
        title: updated.title,
        slug: updated.slug,
        titleOverridden: updated.titleOverridden === true,
      });
    } catch (e) {
      const msg = requestFailureMessageFs(e, (e as Error).message || 'Rename failed.');
      // Surface validation errors from applyRename as 400, anything
      // else (filesystem write failures, etc.) as 500.
      if (/not found/.test(msg)) {
        return res.status(404).json({ error: msg });
      }
      if (/required|empty|characters or fewer|integer/.test(msg)) {
        return res.status(400).json({ error: msg });
      }
      console.error('[chapters-restructure] rename failed', e);
      res.status(500).json({ error: msg });
    }
  },
);

chaptersRestructureRouter.post(
  '/:bookId/chapters/reorder',
  async (req: Request, res: Response) => {
    const body = req.body as Partial<ReorderOp>;
    if (!Array.isArray(body?.order)) {
      return res.status(400).json({ error: 'order (array of integers) is required.' });
    }
    const op: ReorderOp = { order: body.order };
    try {
      const prep = await prepareRestructure(req.params.bookId);
      if ('early' in prep) return res.status(prep.early.status).json(prep.early.body);
      const result = await withBookOp(req.params.bookId, (book) =>
        applyRestructure(book, prep, (state, hints, sentences, _advisoryValid, parseTitles, _source, _count, takes) =>
          applyReorder(state, hints, sentences, op, parseTitles, takes),
        ),
      );
      if (result === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      res.status(result.status).json(result.body);
    } catch (e) {
      console.error('[chapters-restructure] reorder failed', e);
      res.status(500).json({
        error: requestFailureMessageFs(e, (e as Error).message || 'Reorder failed.'),
      });
    }
  },
);
