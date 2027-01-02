/* Per-slice persistence middleware.

   Watches a curated set of action types that represent user edits and
   debounces a PUT /api/books/:bookId/state for the touched slice. Each
   (book, slice) pair has its own debounce window so an edit to cast doesn't
   delay a write to the manuscript, and one book's write never cancels another's.
   Leaving a book sends its queued writes at once (#3395 pass 4, S3).
   Opening a different book also clears any unsaved book-meta draft (#3754,
   #3624) so it cannot fold into the wrong book's save.

   Skipped when no bookId is in scope (library browsing, fresh upload
   before confirm), and when the slices hold a different book than the stage
   (the window after openBook, before hydrate — #3624). Under VITE_USE_MOCKS, PUTs still flow — the mock api
   keeps an in-memory state map (MOCK_BOOK_STATES in src/lib/api.ts) so
   the round-trip works for design fixtures and jsdom tests. */

import type { Middleware } from '@reduxjs/toolkit';
import { castActions, type CastState } from './cast-slice';
import type { ManuscriptState } from './manuscript-slice';
import { selectCastHeld, selectHeldBookId, type LoadedBookState } from './loaded-book-slice';
import type { UiState } from './ui-slice';
import type { ChangeLogState } from './change-log-slice';
import type { BookMetaState } from './book-meta-slice';
import type {
  CastVoice,
  Character,
  MergeRevisions,
  PutStateResponse,
  SliceRevision,
  StateSlice,
} from '../lib/types';
import { api } from '../lib/api';
import { rowsThatLostSettings, withSavedVoices } from '../lib/saved-voices';
import { libraryActions } from './library-slice';
import { notificationsActions } from './notifications-slice';
import { bookMetaActions, type EditableBookMeta, type EditableBookMetaField } from './book-meta-slice';
import type { AnalysisStreamSnapshot } from './analysis-slice';
import {
  CAST_READ_ONLY_DEDUPE_KEY,
  CAST_READ_ONLY_MESSAGE,
  requestCastRehydrate,
  selectCastReadOnly,
  type BookBusyState,
} from './book-busy-slice';

/* Locally-typed shape of the store the middleware reads, declared without
   importing RootState to avoid a circular type reference back through the
   store config. */
interface PersistableRootState {
  ui: UiState;
  cast: CastState;
  manuscript: ManuscriptState;
  /* Optional: a hand-built store without it records no loaded book. */
  loadedBook?: LoadedBookState;
  changeLog: ChangeLogState;
  bookMeta: BookMetaState;
  /* Optional like `settings`: only the toast title fallback reads it. */
  library?: { books: { bookId: string; title: string }[] };
  /* fe-2 — user-tunable autosave debounce. Optional so this type stays
     decoupled from the settings slice's full shape (and tests that build a
     partial root state don't have to supply it). */
  settings?: { autosaveDebounceMs?: number };
  /* Plan 291 — the cast gate's other two legs. Optional: a hand-built store
     without them is never read-only. */
  bookBusy?: BookBusyState;
  analysis?: { activeStream: AnalysisStreamSnapshot | null };
}

const DEFAULT_DEBOUNCE_MS = 500;

/* #1676(c) — action types whose persist failure the user MUST see: a silent
   swallow would leave redux showing the change applied while disk holds the
   prior value. Scoped to the bulk manuscript reassignment and the Listen-view
   book-meta save — the edits where the UI promising persistence while disk
   silently reverts is exactly the failure this sweep exists to close.
   Each entry carries the toast a persist failure should raise.
   `bookMeta/commitDraft` (added #2230) surfaces the server's OWN refusal
   sentence (a 409 rename refused mid-analysis, or a path collision) rather
   than a hardcoded copy, and rolls its optimistic saved[] update back so the
   header stops showing a value the server rejected. */
interface PersistFailureHandler {
  /** `bookTitle` is passed only for a save that was retried and given up on
      (network / 5xx), which can fire seconds after the user left the book —
      so the toast names it. A 4xx refusal is raised at once, on the book the
      user is still on, and gets no title. */
  message: (err: unknown, bookTitle?: string) => string;
  dedupeKey: string;
  /** Optional extra dispatch fired on persist failure — e.g. rolling back an
      optimistic local update. It only runs while the failing book is the
      open one (see the flush's final failure), so it may restore the shared
      draft; `restoreDraft` is false for a 4xx refusal that arrives after the
      book was left, which reverts without touching the draft. Returns the
      action to dispatch. */
  rollback?: (bookId: string, restoreDraft: boolean) => { type: string };
  /** Optional dispatch fired once per successful PUT for each handler among
      the sent entries, with every sent field's value (`landed`) and the
      fields still holding that value (`settled`: no newer build replaced
      them). The book-meta handler folds each landed value into its rollback
      baseline and drops each settled field from the typed set (#3827). */
  onLanded?: (bookId: string, landed: Record<string, unknown>, settled: string[]) => { type: string };
}
/* Plan 289 — the server refused a re-sent save because the book changed since
   it was made (409 `stale_revision`). */
const isStaleRefusal = (err: unknown) => (err as { code?: unknown } | null)?.code === 'stale_revision';
const lineReassignFailedMessage = (err: unknown, bookTitle?: string) =>
  isStaleRefusal(err)
    ? `Line reassignment${bookTitle ? ` in "${bookTitle}"` : ''} wasn't saved: the book was changed elsewhere since you made it.`
    : `Line reassignment${bookTitle ? ` in "${bookTitle}"` : ''} could not be saved. Check your connection and try again.`;
const TOAST_ON_PERSIST_FAILURE: Record<string, PersistFailureHandler> = {
  'manuscript/setSentencesCharacterBulk': {
    message: (err, bookTitle) => lineReassignFailedMessage(err, bookTitle),
    dedupeKey: 'bulk-reassign-persist-failed',
  },
  'manuscript/undoBulkReassign': {
    message: (err, bookTitle) => lineReassignFailedMessage(err, bookTitle),
    dedupeKey: 'bulk-reassign-persist-failed',
  },
  /* #2230 — a refused rename (409: analysis running; or a folder path
     collision) must surface the server's sentence and not leave the persisted
     value claiming a title that never saved. The server message rides on
     err.message (api.putBookState unwraps `{ error }` from the 409 body);
     we strip the api.ts envelope so the toast shows only the refusal sentence,
     degrading gracefully to the raw message if that format ever changes. */
  'bookMeta/commitDraft': {
    message: (err, bookTitle) => {
      const raw = err instanceof Error ? err.message : '';
      const sentence =
        raw.replace(/^Book state PUT failed \(\d+\): /, '') || 'an unknown error occurred';
      return bookTitle
        ? `Book details for "${bookTitle}" couldn't be saved: ${sentence}`
        : `Book details couldn't be saved: ${sentence}`;
    },
    dedupeKey: 'book-meta-persist-failed',
    rollback: (bookId, restoreDraft) => bookMetaActions.rollbackCommitDraft({ bookId, restoreDraft }),
    onLanded: (bookId, landed, settled) =>
      bookMetaActions.commitFieldsLanded({
        bookId,
        landed: landed as Partial<EditableBookMeta>,
        settled: settled as EditableBookMetaField[],
      }),
  },
};

/* Read the user-tuned autosave debounce (fe-2) at flush-scheduling time so a
   change in the Account → Device-local panel takes effect on the next edit, with no
   reload. Falls back to the default when the slice is absent (older persisted
   blob / partial test state). */
function debounceMs(s: PersistableRootState): number {
  const v = s.settings?.autosaveDebounceMs;
  return typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_DEBOUNCE_MS;
}

/* Action types that should trigger a persist. Hydration actions
   (hydrateFromAnalysis, hydrateFromBookState, applyPoll for initial load,
   setImportCandidate) are intentionally absent — those are server-driven
   and would create a write-loop if echoed back. Revisions never persist from
   the client at all (plan 286): the server owns revisions.json and refuses a
   revisions PUT. */
const PERSIST_RULES: Record<
  string,
  { slice: StateSlice; build: (s: PersistableRootState, bookId: string) => unknown }
> = {
  'cast/setCharacters': { slice: 'cast', build: (s) => ({ characters: s.cast.characters }) },
  'cast/declineMatch': { slice: 'cast', build: (s) => ({ characters: s.cast.characters }) },
  'cast/updateCharacter': { slice: 'cast', build: (s) => ({ characters: s.cast.characters }) },
  'cast/renameCharacter': { slice: 'cast', build: (s) => ({ characters: s.cast.characters }) },
  'cast/applyVoiceMatches': { slice: 'cast', build: (s) => ({ characters: s.cast.characters }) },
  /* Manual continuity link (link-prior) must persist the SAME way auto-reuse
     (applyVoiceMatches) does — both stamp `matchedFrom`/`voiceId` on the
     character, so a forced reuse should land the identical durable end-state.
     Without this rule the link-prior endpoint wrote the prior book's alias +
     the source's voiceId but the source's `matchedFrom` lived only in redux
     and was lost on reload — so the "Reused" badge and the merge-picker
     "already linked" suppression (both keyed on `matchedFrom`) silently
     reverted. */
  'cast/applyManualMatch': { slice: 'cast', build: (s) => ({ characters: s.cast.characters }) },
  /* Adding an alias goes through a dedicated server endpoint that writes
     cast.json directly; mirror it into a full-cast persist so the LATEST
     redux (which carries the new alias AND any concurrent rename) is the
     authoritative last writer. Otherwise a debounced cast PUT from an earlier
     edit, or the endpoint reading pre-rename disk, could clobber the alias /
     rename (the intermittent "also-known-as / rename didn't save" race). */
  'cast/applyAddAlias': { slice: 'cast', build: (s) => ({ characters: s.cast.characters }) },
  /* Repoint mutates TWO characters (strip source + append target); mirror
     add-alias' full-cast persist so the latest redux wins any concurrent
     debounced cast PUT. The route also writes cast.json; this is the race-guard. */
  'cast/applyRepointAlias': { slice: 'cast', build: (s) => ({ characters: s.cast.characters }) },
  'cast/lockVoice': { slice: 'cast', build: (s) => ({ characters: s.cast.characters }) },

  'manuscript/setSentenceCharacter': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* #1676(c) — cross-chapter bulk reassignment persists the full manuscript
     patch like every other reassignment. */
  'manuscript/setSentencesCharacterBulk': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* #1676(c) — the undo restore is a committed edit like any reassignment;
     persist the full manuscript patch so the reverted attribution survives a
     reload. */
  'manuscript/undoBulkReassign': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  'manuscript/setSentencesCharacter': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* fs-25 — a hand-set per-quote emotion persists like a reassignment, so the
     manual override survives reload and wins over analyzer/seed emotion. */
  'manuscript/setSentenceEmotion': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* fs-56 — a hand-set per-line instruct persists like the emotion tag, so the
     manual delivery direction survives reload and reaches synth via
     manuscript-edits.json. */
  'manuscript/setSentenceInstruct': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* fs-33 — the bulk emotion backfill persists like a manual tag so detected
     emotions survive reload and reach synth via manuscript-edits.json. */
  'manuscript/applyDetectedEmotions': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* fs-57 — the prosody second pass (detected instruct / vocalization text)
     persists like the detected emotions above; without a rule it reached disk
     only when some later manuscript edit happened to trigger a save (#3435). */
  'manuscript/applyDetectedInstruct': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* #3400 — a chapter restructure re-keys the sentences, and the route has
     already rewritten manuscript-edits.json. A save built before (or during)
     the request carries the old chapter ids and lands after that rewrite, so
     the remap must be the last write queued: this rule replaces any pending
     patch and restarts the debounce. */
  'manuscript/applyChapterRestructure': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  'manuscript/splitSentence': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* fs-58 — a merge is a committed edit; the tombstone must survive reload
     so a re-analysis cannot resurrect the merged-away sentence id.
     Persisted alongside sentences in manuscript-edits.json. */
  'manuscript/mergeSentences': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* 2026-07-01 — sibling to mergeSentences. Deleting the sentence promoted
     into a chapter title must survive reload the same way a merge does. */
  'manuscript/promoteSentenceToTitle': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* fs-58 — text edit (strip_tag review op). Persisted the same way as other
     sentence edits so the corrected text survives reload. */
  'manuscript/setSentenceText': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },
  /* fs-58 Unit B — exclude flag (flag_nonstory review op). Persisted the same
     way as other sentence edits so the exclusion survives reload and is visible
     to the generation pipeline via manuscript-edits.json. */
  'manuscript/setSentenceExcluded': {
    slice: 'manuscript',
    build: (s) => ({ sentences: s.manuscript.sentences, mergedAwayKeys: s.manuscript.mergedAwayKeys }),
  },

  /* Editorial audit trail. Persists the whole `events` array on every
     append — the log is small (one entry per user action) and the server
     route writes the file atomically, so a full rewrite stays cheap. The
     boundary-move aggregator and the reparse wipe both mutate the same
     array, so they share the persistence rule. */
  'changeLog/appendLogEvent': {
    slice: 'changeLog',
    build: (s) => ({ events: s.changeLog.events }),
  },
  'changeLog/bumpBoundaryMove': {
    slice: 'changeLog',
    build: (s) => ({ events: s.changeLog.events }),
  },
  'changeLog/wipeBookShapeEvents': {
    slice: 'changeLog',
    build: (s) => ({ events: s.changeLog.events }),
  },

  'ui/confirmCast': { slice: 'state', build: () => ({ castConfirmed: true }) },

  /* Listen-view metadata editor. Persists, in a single state-slice PUT for the
     currently-open book, only the fields the user typed since the last
     accepted save (title / author / series / narratorCredit / genre /
     publicationDate / description / notes): the keys of the commit snapshot's
     `draft` (#2230), which is also exactly what a rollback reverts. A field
     the user did not type is not sent, so a value the server refused as stale
     and still on screen until the re-read cannot ride a later commit back
     (#3784 P1, review pass 9). The slice's commitDraft folds the draft into
     saved[bookId] before we run, so this read sees the post-commit values. A
     field leaves that set as soon as it lands (#3827), so a later commit does
     not send it again. */
  'bookMeta/commitDraft': {
    slice: 'state',
    build: (s) => {
      const bookId = bookIdFromState(s);
      const saved = bookId ? s.bookMeta.saved[bookId] : null;
      const typed = bookId ? s.bookMeta.lastCommitted?.[bookId]?.draft : null;
      if (!saved || !typed) return {};
      const fields = Object.keys(typed) as EditableBookMetaField[];
      return Object.fromEntries(fields.map((field) => [field, saved[field]]));
    },
  },

};

/* The title `bookId` has on disk, for a toast that can fire after the user left
   it. `lastCommitted` holds the server-accepted baseline while a rename is
   unsaved (`saved` already carries the new, unsaved title then); `saved` is only
   seeded by a full read, so a fresh book on analysing/confirm falls back to its
   library entry. A writer that rewrote the book and re-read the library (Library
   Edit, say) leaves both `bookMeta` copies behind until the next full read
   (`libraryAhead`), so the library entry goes first then. Any other mark keeps
   `bookMeta` first: a library read that answers late can carry a title from
   before a rename. */
export function savedTitleOf(s: PersistableRootState, bookId: string): string | undefined {
  const meta =
    s.bookMeta?.lastCommitted?.[bookId]?.saved?.title ?? s.bookMeta?.saved?.[bookId]?.title;
  const library = s.library?.books?.find((b) => b.bookId === bookId)?.title;
  return s.bookMeta?.libraryAhead?.[bookId] ? (library ?? meta) : (meta ?? library);
}

/* Rules whose patch is keyed by the book itself, not by the loaded slices.
   `bookMeta.saved` is a Record<bookId, …> and commitDraft's build indexes it
   with the stage's book, so it can never carry another book's content. Gating
   it would drop a correct edit and leave the optimistic `saved[A]` /
   `lastCommitted` snapshot (#2230) claiming a save that never happened. */
const BOOK_KEYED_RULES = new Set(['bookMeta/commitDraft']);

/* Plan 291 (#4031, R3) — cast rules that mirror a write a server route has
   already made (the alias routes write cast.json themselves). While the cast
   is read-only they build nothing and raise no toast: the change WAS saved. */
const ROUTE_BACKED_CAST_RULES = new Set(['cast/applyAddAlias', 'cast/applyRepointAlias']);

/* #4098 — the restructure route already rewrote `manuscript-edits.json`; while the
   manuscript is read-only the remap builds nothing and raises no toast. */
const ROUTE_BACKED_MANUSCRIPT_RULES = new Set(['manuscript/applyChapterRestructure']);

/* Persisted action types, exported for tests only so a regression suite can
   loop over every rule (including ones added later). */
export const PERSISTED_ACTION_TYPES = Object.keys(PERSIST_RULES);

function bookIdFromState(s: PersistableRootState): string | null {
  const stage = s.ui.stage as { bookId?: string };
  return stage.bookId ?? null;
}

/* S4 (#3395 pass 4) — the debounce/flush maps below are keyed by this
   composite `${bookId}:${slice}` key, not bare `slice`. Keying by slice alone
   meant a write scheduled for book A shared its timer/pending-patch/generation
   slots with a same-slice write for book B: opening B within A's debounce
   window canceled A's queued timer and clobbered its pending patch, so only
   B's PUT ever went out and A's edit was silently lost. Composite keys give
   each book's queued write its own independent slot, so it flushes to its own
   book regardless of what other books do in the meantime. */
type FlushKey = string;
function flushKey(bookId: string, slice: StateSlice): FlushKey {
  return `${bookId}:${slice}`;
}

/* #3395 pass 4, S3 — dispatched by Layout's per-book hydrate before it
   re-reads a book's disk state. The middleware sends that book's queued
   writes now and the dispatch returns a promise that settles once every
   write for the book has landed or been given up on after the retries
   (#3421), or `null` when nothing is queued or in flight — so the re-read
   never sees disk from before a write that LANDED. It resolves with the
   slices that still failed; a write that was given up on has already raised
   a toast. A given-up save is kept and re-sent first by the book's next
   flush (#3421), so this promise also covers that re-send, and a chapter
   restructure waits for it. It is let go (`dropRetainedSaves`) once the book's
   slices are re-read in full, or the book is deleted. Plan 286 — revisions
   no longer persists from the client, so the write-then-re-read hazard this
   describes now applies only to the other slices.
   Not a reducer action: no slice handles it. */
/* #3421 — what `flushBookPersistence` resolves with: the slices whose write was
   given up on. Empty when every write landed. */
export interface BookFlushOutcome {
  failedSlices: StateSlice[];
}
/* #3421 — gaps before each resend of a failed book-state PUT: 3 resends after
   the first attempt, sent at about 0 s, 1 s, 3 s and 7 s. Precedent: the
   per-book hydrate's doubling read-retry backoff (layout.tsx
   REVISIONS_HYDRATE_RETRY_BASE_MS) and the bounded reconnect loop (api.ts
   RECONNECT_MAX_ATTEMPTS / RECONNECT_BACKOFF_MS). Bounded, unlike the
   hydrate's, because a flush has a waiter (the re-read) that must eventually
   run. */
export const FLUSH_RETRY_DELAYS_MS = [1000, 2000, 4000];
/* A 4xx is a deliberate refusal (analysis running, path collision, consent);
   it will not change in seven seconds, so it is never re-sent. The exceptions
   are a manuscript save's `restructure_pending` (#7044) and
   `sentences_unreadable` (#6933). */
const PUT_REFUSED_RE = /^Book state PUT failed \(4\d\d\)/;
const FLUSH_FAILED_MESSAGE =
  "Some changes to this book couldn't be saved. Check your connection and try again.";
const flushFailedMessage = (title: string) =>
  `Couldn't save your changes to "${title}". Check your connection and try again.`;
/* Plan 289 (D2) — a stale refusal's toast. Never "check your connection": the
   server answered, and the book is being re-read. */
const STALE_MESSAGE =
  "Some changes to this book weren't saved: it was changed elsewhere since you made them.";
const staleMessage = (title: string) =>
  `Your changes to "${title}" weren't saved: the book was changed elsewhere since you made them.`;

/* #7044, #6933 — the server could not finish an interrupted chapter change, or could
   not read the sentences, so it took none. Temporary: the save is kept, and `sentence`
   (the server's) says why. */
const pendingMessage = (sentence: string, title?: string) =>
  title ? `Your changes to "${title}" aren't saved yet. ${sentence}` : sentence;

const FLUSH_BOOK = 'persistence/flushBook';
/* PR #4103 pass 1 C1 (B3) — `sendKeptCast`: the cast gate's rise flush also sends a cast
   save kept after its transport retries ran out, and lets the server answer it (it lands
   before the job registers, or meets the job's 409). Every other flush of a read-only
   cast drops a kept save (`dropKeptCast`). */
export const flushBookPersistence = (bookId: string, opts?: { sendKeptCast?: boolean }) => ({
  type: FLUSH_BOOK,
  payload: bookId,
  ...(opts?.sendKeptCast ? { meta: { sendKeptCast: true } } : {}),
});

/* #3421 — forget the saves of `bookId` that were given up on. Dispatched where
   that book's slices are re-read in full (Layout's full hydrate, with
   `onFullRead`: the user has seen the failure and the revert, so a kept save
   landing later would contradict what they see) and when the book is deleted
   (hygiene: nothing is left for a gone book; the delete also forgets the
   book's details draft and snapshot, #3784 P12-1). On a full read a kept
   `state`-slice save that carries a base stays, and the server refuses it if
   the book moved since (#3784 P2). A based whole-slice save (cast, manuscript,
   changeLog) still goes: the read puts the screen back to disk without it.
   A re-parse or a manuscript replace drops nothing: it rotates the book's
   edit epoch, so the server refuses every kept save (plan 289, D8b). Touches
   only the kept saves — a newer edit already queued for the book is
   untouched. Not a reducer action. */
const DROP_RETAINED = 'persistence/dropRetained';
export const dropRetainedSaves = (bookId: string, onFullRead = false) => ({
  type: DROP_RETAINED,
  payload: bookId,
  onFullRead,
});

/* Plan 289 (D6) — a re-sent save carries the revision it was built against, so
   the server can refuse it if the book changed since. The middleware learns
   each field's token from its own PUT 200s that carried the field and from
   Layout's FULL reads (a revisions-only read re-seeds none of these slices, so
   it teaches nothing). Layout stamps a full read before issuing it: the
   dispatch returns the read's sequence number, and its later
   `learnSliceRevisions` is ignored for a field a PUT has landed on since,
   because the read may predate that write (pass 7, C4). Restructure's post-restructure re-read
   also learns tokens, for the manuscript slice only, via `learnSliceRevisions(..., ['manuscript'])`
   (#4227). A merge teaches `cast` and `manuscript` twice: from its answer, a field whose known
   token equals `before` (`learnMergeRevisions`), and from the read after it, a slice for which the
   book on disk holds what the page holds (cast-gate.ts `learnMergedSlices`, #5609, #6911). Not
   reducer actions. */
const BEGIN_FULL_READ = 'persistence/beginFullRead';
export const beginFullRead = (bookId: string) => ({ type: BEGIN_FULL_READ, payload: bookId });
const LEARN_REVISIONS = 'persistence/learnRevisions';
export const learnSliceRevisions = (
  bookId: string,
  revisions: Partial<Record<StateSlice, SliceRevision>> | undefined,
  readSeq: number,
  /* #4227 — the slices the caller took from the read; every other slice keeps the
     token it knows. Omitted: all of them (Layout's full read hydrates every slice). */
  only?: StateSlice[],
) => ({ type: LEARN_REVISIONS, payload: { bookId, revisions, readSeq, only } });
/* #6911 — a merge moved the cast's and the manuscript's revisions. A field whose token the page
   knew is the one the merge started from takes the one it left, at once: a save that fails before
   the next read is then re-sent against it. A page that knew another token keeps it, so the
   server still refuses over a change the page never read. Not a reducer action. */
const LEARN_MERGE = 'persistence/learnMergeRevisions';
export const learnMergeRevisions = (bookId: string, revisions: MergeRevisions | undefined) => ({
  type: LEARN_MERGE,
  payload: { bookId, revisions },
});
/* #4227 — the token the client last learned for a slice's fields, or an empty map
   when it learned none. The Restructure view compares the manuscript's with the
   one a restructure response names, to tell that the edits moved under it. Not a
   reducer action; a store without this middleware hands the action object back
   (not a token map), which reads as "nothing learned". */
const KNOWN_REVISION = 'persistence/knownRevision';
export const knownSliceRevision = (bookId: string, slice: StateSlice) => ({
  type: KNOWN_REVISION,
  payload: { bookId, slice },
});
/* #3827 — the `state` fields a PUT landed on since a full read was stamped. The
   book-meta hydrate of that read keeps them: the read may predate the landing,
   the same rule C4 applies to the tokens. Not a reducer action. */
const LANDED_SINCE = 'persistence/landedFieldsSince';
export const landedFieldsSince = (bookId: string, readSeq: number) => ({
  type: LANDED_SINCE,
  payload: { bookId, readSeq },
});
/* #3916 — has the book's cast slice a write a read stamped at `readSeq` could not
   have seen: one still queued (outbox entry or debounce timer), one in flight, or
   one that landed after the stamp. Owner decision (2026-10-30): Confirm's entry
   re-read waits for queued saves and never overwrites a save made while it was
   out. This lets a re-read stamped with `beginFullRead` tell whether a cast save
   could post-date what it read; it follows `landedFieldsSince`. Not a reducer
   action. */
const CAST_WRITTEN_SINCE = 'persistence/castWrittenSince';
export const castWrittenSince = (bookId: string, readSeq: number) => ({
  type: CAST_WRITTEN_SINCE,
  payload: { bookId, readSeq },
});
/* Plan 291 (#4031, round 2) — has the cast gate cleared the book's analysis
   era since a read stamped at `readSeq` was issued? Then the gate's own read
   (issued once the run had ended) is newer than that read, which must not
   be hydrated at all — Layout reads again instead: it may predate the run's
   persist, and the cast is no longer read-only to protect it. A latch alone
   does not count: the era still stands, and the gate re-reads after it. Not
   a reducer action. */
const CAST_ERA_CLEARED_SINCE = 'persistence/castEraClearedSince';
export const castEraClearedSince = (bookId: string, readSeq: number) => ({
  type: CAST_ERA_CLEARED_SINCE,
  payload: { bookId, readSeq },
});
/* #6866 — the merge is over: build and queue the saves held while it ran. `unsure`: it was
   answered with an error and may have landed, so each carries the revision the page knew before
   it, and the server refuses it if the merge did move the book. Returns true while a merge that
   was given up on is unsettled (below). Not a reducer action. */
const RELEASE_MERGE_SAVES = 'persistence/releaseMergeSaves';
export const releaseMergeSaves = (bookId: string, unsure: boolean) => ({
  type: RELEASE_MERGE_SAVES,
  payload: { bookId, unsure },
});
/* #6866 — a merge request given up on can still land at any time. From then until a full read
   issued after its answer, the page's cast and lines may be from before it, so their saves carry
   the revision the page knows. A late refusal (`notMerged`) ends it at once. Not a reducer
   action. */
const DROPPED_MERGE = 'persistence/droppedMerge';
export const noteDroppedMerge = (
  bookId: string,
  answer: 'unanswered' | 'mayHaveMerged' | 'notMerged',
) => ({ type: DROPPED_MERGE, payload: { bookId, answer } });
/* #7044 — a chapter change of the book failed on this page, a save was answered
   `restructure_pending`, or a merge met or finished a stopped change (#6933). The server may still finish it (its
   next start, an export, another change), and then the page's chapter numbers are old. While
   marked, every manuscript send carries the tokens the page read, the first one included. Ends
   only with a read that replaces the sentences on screen, stamped after the failure: Layout's
   full read does it through `learnSliceRevisions`, other re-reads say `noteSentencesReread`.
   Not reducer actions. */
const FAILED_CHANGE = 'persistence/failedChapterChange';
export const noteFailedChapterChange = (bookId: string) => ({ type: FAILED_CHANGE, payload: bookId });
const HAS_FAILED_CHANGE = 'persistence/hasFailedChapterChange';
export const hasFailedChapterChange = (bookId: string) => ({ type: HAS_FAILED_CHANGE, payload: bookId });
const SENTENCES_REREAD = 'persistence/sentencesReread';
export const noteSentencesReread = (bookId: string, readSeq: number) => ({
  type: SENTENCES_REREAD,
  payload: { bookId, readSeq },
});
const LEARNED_SLICES: StateSlice[] = ['state', 'cast', 'manuscript', 'changeLog'];

/* #4013 — the `state` fields drawn on a designed cover. */
const COVER_FIELDS = ['title', 'author', 'series', 'seriesPosition', 'isStandalone', 'language'];

/* Plan 289 pass 7 (C1) — a whole-slice build is one outbox unit. */
const WHOLE = '*';

export const persistenceMiddleware: Middleware = (store) => {
  /* Plan 289 pass 7 (C1) — what is still to be saved, per `${bookId}:${slice}`
     key: one entry per field on the partial `state` slice, and ONE entry for
     the whole build (`WHOLE`) on cast, manuscript and changeLog, whose PUT
     replaces the file — a manuscript send without `mergedAwayKeys` would wipe
     the merge tombstones (fs-58). `base` is the revision a failed send of the
     value was made against (C3); `handler` owns the unit's failure toast,
     rollback and success prune. A KEPT save is a key's idle outbox: entries,
     but no debounce timer and no flight (C7). */
  type Entry = { value: unknown; base?: SliceRevision; handler?: PersistFailureHandler };
  const outbox = new Map<FlushKey, Map<string, Entry>>();
  const boxOf = (key: FlushKey) => {
    let box = outbox.get(key);
    if (!box) outbox.set(key, (box = new Map()));
    return box;
  };
  const timers = new Map<FlushKey, ReturnType<typeof setTimeout>>();
  /* C2 — each key's one running send loop, so at most one PUT per key is in
     transit, and `flushBookPersistence` can await it. Settles, never rejects. */
  const flights = new Map<FlushKey, Promise<{ slice: StateSlice; ok: boolean }>>();
  /* Plan 289 (D6, C4) — each key's last-known token per field, learned from the
     fields a PUT 200 carried, from full and re-reads (see `beginFullRead`) and
     from a merge (`learnMergeRevisions` and the read after it). An absent field
     is unknown: a failed send of it stays unconditional. */
  const known = new Map<FlushKey, SliceRevision>();
  /* Per field, the `clock` reading of the latest PUT 200 that carried it; a full
     read stamped before that teaches nothing for the field. */
  const landedAt = new Map<FlushKey, Record<string, number>>();
  /* Plan 291 — per book, the `clock` reading at which its era was last cleared. */
  const eraClearedAt = new Map<string, number>();
  let clock = 0;
  /* #6866 — the cast and manuscript saves made while the book's characters are being merged.
     Built at once they would hold the merged-away character, so each is built when the merge
     is over, or when something else needs it sent. `early` is the build of the time, for a
     book the slices no longer hold by then. */
  type Held = {
    bookId: string;
    rule: (typeof PERSIST_RULES)[string];
    early: unknown;
    handler?: PersistFailureHandler;
  };
  const heldSaves = new Map<FlushKey, Held>();
  /* #6866 — per book, the dropped merge requests still unanswered and the `clock` reading of the
     latest answer that may have merged (`noteDroppedMerge`). */
  const dropped = new Map<string, { open: number; since: number }>();
  const mayPredateMerge = (bookId: string, slice: StateSlice) =>
    dropped.has(bookId) && (slice === 'cast' || slice === 'manuscript');
  /* #7044 — per book, the `clock` reading of the latest failed or pending chapter change. */
  const failedChange = new Map<string, number>();
  /* Per book, the code of the pending save that has been said; forgotten when a sentence save
     gets an answer that ends it, or another book is opened. */
  const pendingSaid = new Map<string, string>();
  const endFailedChange = (bookId: string, readSeq: number) => {
    const since = failedChange.get(bookId);
    if (since === undefined || readSeq <= since) return;
    failedChange.delete(bookId);
    /* A save queued before this read was built from the sentences it replaces. */
    const key = flushKey(bookId, 'manuscript');
    for (const e of outbox.get(key)?.values() ?? []) e.base ??= { ...known.get(key) };
  };

  /* The token fields a unit's value carries: its own name on `state`, the
     build's defined fields on a whole-slice unit. An undefined value is not
     sent (JSON drops it), so it carries nothing. */
  const fieldsOf = (unit: string, value: unknown): string[] =>
    value === undefined
      ? []
      : unit !== WHOLE
        ? [unit]
        : Object.keys(value as object).filter((f) => (value as Record<string, unknown>)[f] !== undefined);
  const toast = (message: string, dedupeKey: string) =>
    store.dispatch(notificationsActions.pushToast({ kind: 'error', message, dedupeKey }));

  /* The book the stage named after the previous action — when it changes,
     that book's queued writes are sent at once (S3). */
  let lastBookId: string | null = bookIdFromState(store.getState() as PersistableRootState);

  /* #3754 / #3624 — the last NON-NULL book the stage named, for the metadata
     draft clear in the handler below. Unlike `lastBookId` (S3), a trip to the
     library never nulls this, so B -> home -> B still reads as the same book
     and keeps the user's unsaved draft. */
  let lastOpenBookId: string | null = bookIdFromState(store.getState() as PersistableRootState);

  /* C2 — start a key's flight. Only a debounce timer and a book flush call
     this; a flight's own end never does, so a give-up cannot restart itself. */
  const pump = (bookId: string, slice: StateSlice) => {
    const key = flushKey(bookId, slice);
    if (flights.has(key) || !outbox.get(key)?.size) return;
    flights.set(key, run(bookId, slice));
  };
  /* Plan 291 (#4031, round 1) — a cast save kept after transport failures
     never lands once the book's cast is read-only: the run's rows win, and
     the re-read after the run replaces the screen. It is dropped with the
     read-only toast - except by the gate's rise flush (`sendKeptCast`, C1), which
     sends it while it can still land before the job, or meet its 409. #4098 —
     the same holds for a kept manuscript save (`slice` picks the key). */
  const dropKeptCast = (bookId: string, slice: 'cast' | 'manuscript'): boolean => {
    const key = flushKey(bookId, slice);
    if (!selectCastReadOnly(store.getState() as PersistableRootState, bookId)) return false;
    outbox.delete(key);
    toast(CAST_READ_ONLY_MESSAGE, CAST_READ_ONLY_DEDUPE_KEY);
    return true;
  };
  /* C7 — send the book's kept saves (idle keys), in slice order. */
  const pumpKept = (bookId: string, sendKeptCast = false) => {
    for (const slice of LEARNED_SLICES) {
      const key = flushKey(bookId, slice);
      if (!outbox.get(key)?.size || timers.has(key) || flights.has(key)) continue;
      if ((slice === 'cast' || slice === 'manuscript') && !sendKeptCast && dropKeptCast(bookId, slice)) continue;
      pump(bookId, slice);
    }
  };
  /* Send every queued write for `bookId` now instead of at the end of its
     debounce, kept saves first. A running flight carries what is queued on its
     next attempt or its follow-up. */
  const flushBookNow = (bookId: string, sendKeptCast = false) => {
    releaseHeld(bookId);
    pumpKept(bookId, sendKeptCast);
    for (const slice of LEARNED_SLICES) {
      const key = flushKey(bookId, slice);
      const timer = timers.get(key);
      if (!timer) continue;
      clearTimeout(timer);
      timers.delete(key);
      pump(bookId, slice);
    }
  };

  /* Merge one build into the key's outbox and (re)start its debounce. */
  const queue = (
    bookId: string,
    slice: StateSlice,
    built: Record<string, unknown>,
    handler?: PersistFailureHandler,
    base?: SliceRevision,
  ) => {
    const key = flushKey(bookId, slice);
    /* C1 — merge the build into the outbox, newest value per unit. A changed
       unit is a live edit: it replaces the entry with no base. An unchanged
       one keeps its entry, base included — `commitDraft` re-sends every field
       typed since the last accepted save, and a notes commit must not strip a
       kept title's base. `confirmCast` and `commitDraft` thereby combine (#3784). The
       failure handler is sticky: a bulk reassignment still unsent owns the
       unit's toast even when a plain edit rode along. */
    const box = boxOf(key);
    const units: [string, unknown][] = slice === 'state' ? Object.entries(built) : [[WHOLE, built]];
    for (const [unit, value] of units) {
      const prev = box.get(unit);
      const same =
        !!prev &&
        (unit === WHOLE
          ? Object.keys(built).every((f) => Object.is((prev.value as Record<string, unknown>)[f], built[f]))
          : Object.is(prev.value, value));
      box.set(unit, same ? { ...prev!, handler: handler ?? prev!.handler } : { value, base, handler: handler ?? prev?.handler });
    }
    /* C2 — a timer that fires sends the book's kept saves first, then this key;
       while the key's flight runs it does nothing, and the flight's own end
       sends what is queued. */
    const prev = timers.get(key);
    if (prev) clearTimeout(prev);
    timers.set(
      key,
      setTimeout(() => {
        pumpKept(bookId);
        timers.delete(key);
        pump(bookId, slice);
      }, debounceMs(store.getState() as PersistableRootState)),
    );
  };
  const releaseHeld = (bookId: string, unsure = false) => {
    const now = store.getState() as PersistableRootState;
    const holds = (selectHeldBookId(now) ?? bookIdFromState(now)) === bookId;
    for (const [key, h] of heldSaves) {
      if (h.bookId !== bookId) continue;
      heldSaves.delete(key);
      const built = holds ? h.rule.build(now, bookId) : h.early;
      const base = unsure ? { ...known.get(key) } : undefined;
      queue(bookId, h.rule.slice, built as Record<string, unknown>, h.handler, base);
    }
  };

  /* #4013 — a save that carried a rendered field may have re-rendered the
     designed cover: read its new URL into the library. Best-effort; the next
     library read carries it anyway. */
  const refreshCoverUrl = async (bookId: string) => {
    try {
      const { coverImageUrl } = await api.getCoverMeta(bookId);
      store.dispatch(libraryActions.setCoverUrl(bookId, coverImageUrl));
    } catch (err) {
      console.debug(`[persist] could not refresh the cover URL of ${bookId}`, err);
    }
  };

  /* #6259 — a save can give a row a voice: a new link takes the earlier book's. The screens read
     the rows, so take the saved voices, unless another book was loaded meanwhile. */
  const applySavedVoices = (bookId: string, patch: unknown, saved?: CastVoice[]) => {
    const s = store.getState() as PersistableRootState;
    const sent = (patch as { characters?: Character[] } | undefined)?.characters;
    if (!saved || !sent) return;
    for (const row of rowsThatLostSettings(sent, saved)) {
      store.dispatch(
        notificationsActions.pushToast({
          kind: 'warn',
          message: `This page was out of date, so some voice settings for ${row.name} were not saved. Check the voice ${row.name} has now.`,
          dedupeKey: `book-persist-voice:${bookId}:${row.id}`,
        }),
      );
    }
    if ((selectHeldBookId(s) ?? bookIdFromState(s)) !== bookId) return;
    const next = withSavedVoices(s.cast.characters, sent, saved);
    if (next !== s.cast.characters) store.dispatch(castActions.hydrateCharacters(next));
  };

  /* C2 / C5 / C6 — one key's send loop. Each attempt re-snapshots the outbox,
     so a value built meanwhile rides it; after a server answer, what is left
     goes at once unless a debounce timer is pending (that timer sends it, so
     typing still coalesces). A transport failure (network / 5xx), or a
     manuscript save's `restructure_pending` (#7044) or `sentences_unreadable`
     (#6933), is retried at +1 s, +2 s,
     +4 s, then given up on. */
  const run = async (bookId: string, slice: StateSlice): Promise<{ slice: StateSlice; ok: boolean }> => {
    const key = flushKey(bookId, slice);
    const box = boxOf(key);
    let failures = 0;
    let ok = true;
    for (;;) {
      /* #6857 — built from rows that may hold a deleted voice: never sent. */
      if (slice === 'cast' && selectCastHeld(store.getState() as PersistableRootState, bookId)) {
        box.clear();
        const title = savedTitleOf(store.getState() as PersistableRootState, bookId);
        toast(title ? staleMessage(title) : STALE_MESSAGE, `book-persist-stale:${bookId}`);
        ok = false;
        break;
      }
      const doubted =
        mayPredateMerge(bookId, slice) || (slice === 'manuscript' && failedChange.has(bookId));
      const sent = new Map(Array.from(box, ([u, e]) => [u, { value: e.value, based: doubted || !!e.base, handler: e.handler }]));
      const knownAtSend = { ...known.get(key) };
      const base: SliceRevision = Object.assign(
        {},
        doubted ? knownAtSend : undefined,
        ...Array.from(box.values(), (e) => e.base),
      );
      const patch =
        slice === 'state'
          ? Object.fromEntries(Array.from(sent).flatMap(([u, s]) => (s.value === undefined ? [] : [[u, s.value]])))
          : sent.get(WHOLE)?.value;
      /* "Holds the sent value": no newer build replaced the unit meanwhile. */
      const holds = (u: string) => box.has(u) && Object.is(box.get(u)!.value, sent.get(u)?.value);
      try {
        const res = (await api.putBookState(
          bookId,
          Object.keys(base).length > 0 ? { slice, patch, baseRevision: base } : { slice, patch },
        )) as PutStateResponse | undefined;
        failures = 0;
        if (slice === 'manuscript') pendingSaid.delete(bookId);
        /* C4 — learn only the fields this request carried: the revision also
           covers fields it did not write, which may hold an outside write the
           screen never showed (R1). A 200 with no revision (an older server)
           leaves them unknown. The units still holding the sent value are
           saved; each landed book-meta field is folded into the commit's
           rollback baseline, and leaves its typed set unless a newer build
           replaced it; a snapshot whose typed set empties is deleted, so a
           queued newer commit keeps its snapshot, now based on the newest
           landed value (#2230 N7, #3827). */
        const tick = ++clock;
        const kn = { ...known.get(key) };
        const la = landedAt.get(key) ?? {};
        const landed = new Map<PersistFailureHandler, { values: Record<string, unknown>; settled: string[] }>();
        for (const [u, s] of sent) {
          for (const f of fieldsOf(u, s.value)) {
            la[f] = tick;
            if (res?.revision?.[f] !== undefined) kn[f] = res.revision[f];
            else delete kn[f];
          }
          const h = s.handler;
          if (h?.onLanded && s.value !== undefined) {
            let l = landed.get(h);
            if (!l) landed.set(h, (l = { values: {}, settled: [] }));
            l.values[u] = s.value;
            if (holds(u)) l.settled.push(u);
          }
          if (!holds(u)) continue;
          box.delete(u);
        }
        known.set(key, kn);
        landedAt.set(key, la);
        if (slice === 'cast') applySavedVoices(bookId, patch, res?.castVoices);
        for (const [h, l] of landed) store.dispatch(h.onLanded!(bookId, l.values, l.settled));
        if (slice === 'state' && COVER_FIELDS.some((f) => sent.has(f))) void refreshCoverUrl(bookId);
      } catch (err) {
        console.error(`[persist] PUT /api/books/${bookId}/state slice=${slice} failed`, err);
        const code = (err as { code?: unknown } | null)?.code;
        const pending =
          slice === 'manuscript' && (code === 'restructure_pending' || code === 'sentences_unreadable');
        if (isStaleRefusal(err)) {
          /* Plan 289 (D2, C6) — the server wrote nothing: a field it names was
             changed elsewhere since this unit's base. Only a based unit can be
             stale; a missing or useless `fields` reads as every based unit.
             A refused unit is dropped (a 4xx is final) and not rolled back:
             the baseline is older than disk, so restoring it would show the
             user neither value. The book is marked for a full re-read (Layout
             re-reads it now if open), with one toast naming it. A unit a newer
             build replaced is left to that value: no toast, no re-read (P6-3,
             OD-C3). Every other unit goes in the follow-up with its base. A
             refused book-meta field stops being the user's pending edit
             (`refused`), so a later details commit does not send it again
             (#3784 P1). */
          failures = 0;
          if (slice === 'manuscript') pendingSaid.delete(bookId);
          const named = (err as { fields?: unknown }).fields;
          const based = Array.from(sent.keys()).filter((u) => sent.get(u)!.based);
          const hit = based.filter(
            (u) => Array.isArray(named) && fieldsOf(u, sent.get(u)!.value).some((f) => named.includes(f)),
          );
          /* No unit carried a base: the server can refuse that too, when it first
             had to finish a stopped chapter change (#7044). The refusal is final
             for the whole send, or the same send would repeat forever. */
          const dropped = (hit.length > 0 ? hit : based.length > 0 ? based : Array.from(sent.keys())).filter(holds);
          /* #7044 — the page's sentences are out of date until the read below is on screen:
             an edit made from them is sent with the revision they were read at. */
          if (slice === 'manuscript' && (based.length === 0 || dropped.length > 0)) {
            failedChange.set(bookId, ++clock);
          }
          if (dropped.length > 0) {
            const handler = dropped.map((u) => box.get(u)!.handler).find(Boolean);
            for (const u of dropped) box.delete(u);
            const title = savedTitleOf(store.getState() as PersistableRootState, bookId);
            toast(
              handler ? handler.message(err, title) : title ? staleMessage(title) : STALE_MESSAGE,
              `book-persist-stale:${bookId}`,
            );
            const refused = slice === 'state' ? dropped : [];
            store.dispatch(bookMetaActions.markNeedsFullRead({ bookId, refused }));
            ok = false;
          }
        } else if (
          (slice === 'cast' || slice === 'manuscript') &&
          (err as { code?: unknown } | null)?.code === 'book_busy'
        ) {
          /* Plan 291 (#4031, item 6) — an analysis job holds the book: the
             server wrote nothing and will refuse every cast save until it
             ends. Drop what is queued (the cast is read-only now), toast,
             latch the era and ask the gate to re-read once the run is over.
             The analysis copy when the busy cache lists it, else the
             server's own sentence. Read before the latch, which drops the
             book's busy entry. #4098 - a manuscript PUT takes this same path. */
          failures = 0;
          for (const u of Array.from(box.keys())) box.delete(u);
          const listed =
            (store.getState() as PersistableRootState).bookBusy?.busyByBook?.[bookId]?.includes('analysis') ?? false;
          const raw = err instanceof Error ? err.message : String(err);
          toast(
            listed ? CAST_READ_ONLY_MESSAGE : raw.replace(/^Book state PUT failed \(\d+\): /, ''),
            listed ? CAST_READ_ONLY_DEDUPE_KEY : `${slice}-persist-busy:${bookId}`,
          );
          store.dispatch(castActions.latchAnalysisEra({ bookId }));
          store.dispatch(requestCastRehydrate(bookId));
          ok = false;
        } else if (!pending && PUT_REFUSED_RE.test(err instanceof Error ? err.message : String(err))) {
          /* A deliberate refusal (analysis running, path collision, consent): it
             will not change on a re-send. A book-meta commit whose entries all
             still hold their sent values is rolled back, restoring the draft
             only while its book is open (P6-1, #3782); if a newer commit is
             queued, that one owns the outcome. A unit with no rollback handler
             that rode along stays, and goes in the follow-up (R2). A send with
             no rollback handler is dropped, toasting only a toast handler's
             message (bulk reassign). */
          failures = 0;
          const bookOpen = bookIdFromState(store.getState() as PersistableRootState) === bookId;
          const rollbacks = new Set(Array.from(sent.values(), (s) => s.handler).filter((h) => h?.rollback));
          if (rollbacks.size === 0) {
            const dropped = Array.from(sent.keys()).filter(holds);
            const handler = dropped.map((u) => box.get(u)!.handler).find(Boolean);
            for (const u of dropped) box.delete(u);
            if (handler) toast(handler.message(err), handler.dedupeKey);
            if (dropped.length > 0) ok = false;
          }
          for (const h of rollbacks) {
            const owned = Array.from(box).flatMap(([u, e]) => (e.handler === h ? [u] : []));
            if (!owned.every(holds)) continue;
            for (const u of owned) box.delete(u);
            toast(h!.message(err), h!.dedupeKey);
            store.dispatch(h!.rollback!(bookId, bookOpen));
            ok = false;
          }
        } else {
          /* #7044 — `restructure_pending` comes here too: kept and re-sent like a
             failed connection. The server may finish the change at any time from
             now, so the book is marked as after a failed change. `sentences_unreadable`
             (#6933) is kept the same way, unmarked: nothing will renumber the lines. */
          if (pending) {
            if (code === 'restructure_pending') failedChange.set(bookId, ++clock);
            if (pendingSaid.get(bookId) !== code) {
              pendingSaid.set(bookId, code as string);
              const sentence = (err as Error).message.replace(/^Book state PUT failed \(\d+\): /, '');
              const title = savedTitleOf(store.getState() as PersistableRootState, bookId);
              toast(pendingMessage(sentence, title), `book-persist-restructure:${bookId}`);
            }
          }
          /* C3 — a re-send of a value is checked against the revision its first
             failed send was made against, so the server refuses it if the book
             moved on. A unit a newer build replaced is a live edit: no base. */
          for (const [u, s] of sent) {
            const e = box.get(u);
            if (!e || e.base || !holds(u)) continue;
            const b = Object.fromEntries(
              fieldsOf(u, s.value).flatMap((f) => (knownAtSend[f] === undefined ? [] : [[f, knownAtSend[f]]])),
            );
            if (Object.keys(b).length > 0) e.base = b;
          }
          if (++failures <= FLUSH_RETRY_DELAYS_MS.length) {
            await new Promise<void>((resolve) => setTimeout(resolve, FLUSH_RETRY_DELAYS_MS[failures - 1]));
            continue;
          }
          /* Plan 291 — given up while the cast is read-only: dropped, never
             kept (see dropKeptCast). */
          if ((slice === 'cast' || slice === 'manuscript') && selectCastReadOnly(store.getState() as PersistableRootState, bookId)) {
            box.clear();
            toast(CAST_READ_ONLY_MESSAGE, CAST_READ_ONLY_DEDUPE_KEY);
            ok = false;
            break;
          }
          /* Given up on (#3421): the units stay, kept for the book's next
             flush. The rollback restores a shared, book-agnostic draft, and the
             retry window lets the user open another book first, so it only runs
             while this book is open; after leaving, a book-meta save is kept
             and re-sent too (f8871b1a). The toast fires seconds after the user
             may have left, so it names the book. */
          const s = store.getState() as PersistableRootState;
          const title = savedTitleOf(s, bookId);
          const handler = Array.from(sent.values(), (x) => x.handler).find(Boolean);
          /* A pending save has had its toast; the connection is fine. */
          if (!pending) {
            toast(
              handler ? handler.message(err, title) : title ? flushFailedMessage(title) : FLUSH_FAILED_MESSAGE,
              handler?.dedupeKey ?? `book-persist-failed:${bookId}`,
            );
          }
          if (bookIdFromState(s) === bookId) {
            for (const h of new Set(Array.from(sent.values(), (x) => x.handler))) {
              if (!h?.rollback) continue;
              for (const [u, e] of Array.from(box)) if (e.handler === h) box.delete(u);
              store.dispatch(h.rollback(bookId, true));
            }
          }
          ok = false;
          break;
        }
      }
      if (box.size === 0 || timers.has(key)) break;
    }
    flights.delete(key);
    if (box.size === 0 && outbox.get(key) === box) outbox.delete(key);
    return { slice, ok };
  };

  return (next) => (action) => {
    const clearing = (action as { type?: string }).type === castActions.clearAnalysisEra.type;
    const clearBook = clearing ? (action as { payload: { bookId: string } }).payload.bookId : null;
    const hadEra =
      clearBook !== null && !!(store.getState() as PersistableRootState).cast?.analysisEra?.[clearBook];
    const result = next(action);
    const a = action as { type?: string; payload?: unknown };
    const type = a?.type;
    if (!type) return result;
    if (hadEra && !(store.getState() as PersistableRootState).cast?.analysisEra?.[clearBook!]) {
      eraClearedAt.set(clearBook!, ++clock);
    }

    const after = store.getState() as PersistableRootState;
    const bookId = bookIdFromState(after);
    /* S3 — scope moved off a book: send its queued writes now, so a quick
       return re-reads disk that already has them (and the re-read awaits
       any still in flight via FLUSH_BOOK below). */
    if (lastBookId !== bookId) {
      if (lastBookId) flushBookNow(lastBookId);
      lastBookId = bookId;
    }

    if (type === RELEASE_MERGE_SAVES) {
      const { bookId: merged, unsure } = a.payload as { bookId: string; unsure: boolean };
      releaseHeld(merged, unsure);
      return dropped.has(merged);
    }

    if (type === DROPPED_MERGE) {
      const { bookId: merged, answer } = a.payload as ReturnType<typeof noteDroppedMerge>['payload'];
      const d = dropped.get(merged) ?? { open: 0, since: 0 };
      if (answer === 'unanswered') d.open++;
      else d.open--;
      if (answer === 'mayHaveMerged') d.since = ++clock;
      if (d.open === 0 && d.since === 0) dropped.delete(merged);
      else dropped.set(merged, d);
      return result;
    }

    if (type === LEARN_MERGE) {
      const { bookId: merged, revisions } = a.payload as ReturnType<typeof learnMergeRevisions>['payload'];
      for (const slice of ['cast', 'manuscript'] as const) {
        /* #6933 — nor may a merge's own answer hand a marked book's save a newer base. */
        if (slice === 'manuscript' && failedChange.has(merged)) continue;
        const key = flushKey(merged, slice);
        const kn = { ...known.get(key) };
        for (const [f, token] of Object.entries(revisions?.after[slice] ?? {})) {
          if (kn[f] !== undefined && kn[f] === revisions!.before[slice]?.[f]) kn[f] = token;
        }
        known.set(key, kn);
      }
      return result;
    }

    if (type === BEGIN_FULL_READ) return ++clock;

    if (type === FAILED_CHANGE) {
      failedChange.set(a.payload as string, ++clock);
      return result;
    }

    if (type === HAS_FAILED_CHANGE) return failedChange.has(a.payload as string);

    if (type === SENTENCES_REREAD) {
      const { bookId: readBook, readSeq } = a.payload as { bookId: string; readSeq: number };
      endFailedChange(readBook, readSeq);
      return result;
    }

    if (type === KNOWN_REVISION) {
      const { bookId: readBook, slice } = a.payload as { bookId: string; slice: StateSlice };
      return { ...known.get(flushKey(readBook, slice)) };
    }

    if (type === LANDED_SINCE) {
      const { bookId: readBook, readSeq } = a.payload as { bookId: string; readSeq: number };
      const la = landedAt.get(flushKey(readBook, 'state')) ?? {};
      return Object.keys(la).filter((f) => la[f] > readSeq);
    }

    if (type === CAST_WRITTEN_SINCE) {
      const { bookId: readBook, readSeq } = a.payload as { bookId: string; readSeq: number };
      const key = flushKey(readBook, 'cast');
      if (heldSaves.has(key)) return true;
      if ((outbox.get(key)?.size ?? 0) > 0 || timers.has(key) || flights.has(key)) return true;
      return Object.values(landedAt.get(key) ?? {}).some((tick) => tick > readSeq);
    }

    if (type === CAST_ERA_CLEARED_SINCE) {
      const { bookId: readBook, readSeq } = a.payload as { bookId: string; readSeq: number };
      return (eraClearedAt.get(readBook) ?? 0) > readSeq;
    }

    if (type === LEARN_REVISIONS) {
      const { bookId: readBook, revisions, readSeq, only } = a.payload as {
        bookId: string;
        revisions?: Partial<Record<StateSlice, SliceRevision>>;
        readSeq: number;
        only?: StateSlice[];
      };
      /* C4 — every field the read covers, except one a PUT landed on since the
         read was stamped. */
      if (!only) endFailedChange(readBook, readSeq);
      for (const slice of only ?? LEARNED_SLICES) {
        /* #7044 — a token-only read must not hand a marked book's save a newer base. */
        if (slice === 'manuscript' && failedChange.has(readBook)) continue;
        const key = flushKey(readBook, slice);
        /* #6866 — a save queued before this read was built from the rows it replaces. */
        if (!only && mayPredateMerge(readBook, slice)) {
          for (const e of outbox.get(key)?.values() ?? []) e.base ??= { ...known.get(key) };
        }
        const la = landedAt.get(key) ?? {};
        const kn = { ...known.get(key) };
        for (const f of new Set([...Object.keys(kn), ...Object.keys(revisions?.[slice] ?? {})])) {
          if ((la[f] ?? 0) > readSeq) continue;
          const token = revisions?.[slice]?.[f];
          if (token !== undefined) kn[f] = token;
          else delete kn[f];
        }
        known.set(key, kn);
      }
      const d = dropped.get(readBook);
      if (!only && d && d.open === 0 && readSeq > d.since) dropped.delete(readBook);
      return result;
    }

    if (type === DROP_RETAINED && typeof a.payload === 'string') {
      const onRead = (a as { onFullRead?: boolean }).onFullRead;
      for (const slice of LEARNED_SLICES) {
        const key = flushKey(a.payload, slice);
        const box = outbox.get(key);
        if (!box || timers.has(key) || flights.has(key)) continue;
        /* P2 — a based `state` save stays, for the server to judge. */
        const keepBased = onRead && slice === 'state';
        for (const [u, e] of Array.from(box)) {
          if (keepBased && e.base) continue;
          box.delete(u);
        }
        if (box.size === 0) outbox.delete(key);
      }
      /* #3784 P12-1 — without `onFullRead` this is the book's delete: forget
         its details snapshot, and the draft if it was typed on that book. Done
         here because only the middleware knows which book the shared draft
         belongs to (`lastOpenBookId`, below). */
      if (!onRead) {
        const ownsDraft = a.payload === lastOpenBookId;
        store.dispatch(bookMetaActions.forgetBook({ bookId: a.payload, ownsDraft }));
      }
      return result;
    }

    /* #3754 / #3624 — the unsaved Listen-view metadata draft belongs to the
       book it was typed on. Opening a DIFFERENT book clears it: the draft is
       global (not keyed per book), so left alone it would fold into the
       newly-opened book's `saved` on the next commitDraft — and the #3748
       gate deliberately exempts commitDraft (its build reads the per-book
       `saved[stageBookId]`), so nothing else stops that. It clears only on a
       switch to a different book, not when leaving for the library or
       returning to the same one (B -> home -> B keeps the user's typing), and
       it cannot use `lastBookId` because S3 above nulls that on the library —
       hence the separate `lastOpenBookId`, which only ever holds a book. */
    if (
      bookId !== null &&
      lastOpenBookId !== null &&
      bookId !== lastOpenBookId &&
      Object.keys(after.bookMeta?.draft ?? {}).length > 0
    ) {
      store.dispatch(bookMetaActions.cancelDraft());
    }
    if (bookId !== null && bookId !== lastOpenBookId) pendingSaid.clear();
    if (bookId !== null) lastOpenBookId = bookId;

    if (type === FLUSH_BOOK && typeof a.payload === 'string') {
      const target = a.payload;
      flushBookNow(target, (a as { meta?: { sendKeptCast?: boolean } }).meta?.sendKeptCast === true);
      const waits = LEARNED_SLICES.flatMap((slice) => flights.get(flushKey(target, slice)) ?? []);
      return waits.length > 0
        ? Promise.all(waits).then(
            (rs): BookFlushOutcome => ({
              failedSlices: rs.filter((r) => !r.ok).map((r) => r.slice),
            }),
          )
        : null;
    }

    const rule = PERSIST_RULES[type];
    if (!rule) return result;
    if (!bookId) return result;

    /* #3624 — the patch is built from the slices as they are RIGHT NOW, but
       the target comes from the stage. Between `openBook(A)` and A's hydrate
       the stage says A while cast / manuscript / changeLog still hold B, so an
       edit here would write B's content into A's files. The loaded-book pair
       records which book they hold (#3519): it moves with the manuscript
       slice's identity actions, and a book read hydrates cast and changeLog in
       the same tick. After a reload the restored id counts as held while the
       pair is empty (selectHeldBookId). Drop the write silently. With neither
       naming one, nothing records another book, so it persists. */
    const held = selectHeldBookId(after);
    if (held !== null && held !== bookId && !BOOK_KEYED_RULES.has(type)) {
      console.warn(
        `[persist] dropped ${type}: slices hold book ${held}, stage is ${bookId} (#3624)`,
      );
      return result;
    }

    /* #6857 — the rows may hold a deleted voice until they are read again. The views are
       gated meanwhile, so this drops no edit a user could see made. */
    if (rule.slice === 'cast' && selectCastHeld(after, bookId)) {
      console.warn(`[persist] dropped ${type}: the cast of ${bookId} waits for a read (#6857)`);
      return result;
    }

    /* Plan 291 (#4031), invariant 7 — while the book's cast is read-only (its
       analysis runs, or its era is latched until a re-read), no cast rule
       builds or queues anything. A whole-slice save would overwrite the run's
       rows. One deduped toast says so; a mirror of a route's own write says
       nothing (R3). The disabled controls are UX only: this is what makes it
       correct. #4098 - the manuscript is read-only under the same predicate (both
       jobs rewrite `manuscript-edits.json` wholesale at their persist). */
    if ((rule.slice === 'cast' || rule.slice === 'manuscript') && selectCastReadOnly(after, bookId)) {
      const routeBacked =
        ROUTE_BACKED_CAST_RULES.has(type) ||
        ROUTE_BACKED_MANUSCRIPT_RULES.has(type) ||
        (a as { meta?: { routeBacked?: boolean } }).meta?.routeBacked === true;
      if (!routeBacked) toast(CAST_READ_ONLY_MESSAGE, CAST_READ_ONLY_DEDUPE_KEY);
      return result;
    }

    const key = flushKey(bookId, rule.slice);
    const built = rule.build(after, bookId) as Record<string, unknown>;
    const handler = TOAST_ON_PERSIST_FAILURE[type];
    if (
      (rule.slice === 'cast' || rule.slice === 'manuscript') &&
      after.ui.mergingBookId === bookId
    ) {
      heldSaves.set(key, { bookId, rule, early: built, handler: handler ?? heldSaves.get(key)?.handler });
      return result;
    }
    queue(bookId, rule.slice, built, handler);
    return result;
  };
};
