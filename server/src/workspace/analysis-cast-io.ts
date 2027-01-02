/* The analysis jobs' ONLY cast.json writer (#4031, plan 291 Task 8).

   Every function here takes the cast lock itself and does its whole
   read -> decide -> write inside it (CLAUDE.md cast rules 1 and 2): the cast is
   re-read under the lock and the plan is overlaid onto THAT, never onto the
   snapshot the run took at its start, so a merge, delete, dismissal or edit a
   route made mid-run is never reverted. Nothing slow runs under the lock - the
   library scan behind the stale-link prune is precomputed
   (`staleReuseLinkKeys`), the dedup/fold/model calls all happen before the
   caller gets here.

   Lock order: `cast` -> `book` (the persist's `book` span, which covers the
   merge-tombstone read, the recount, the cast.json write and the manuscript-edits
   write, nests `withBookLock` inside `withCastLock`; no `book` holder takes `cast`). No
   function here nests `withCastLock`, and none records a retirement: the
   persist RETURNS them and the caller records them after this lock is
   released (`cast` -> `cast-id-history` is allowed, but the history write is
   deliberately outside the cast span, as it always was).

   These writers drop a superseded run's write (#3437): each captures the run-epoch fence at
   entry and, as the first statement inside the cast lock, throws `StaleRunEpochError` when a
   newer analysis run has registered for the manuscript - before reading or writing anything.

   A `LockAcquisitionTimeoutError` from the cast lock propagates untouched; the
   caller parks it and finishes its other writes before surfacing it.

   Rule 11 (invariant 6): a row the job added is ledgered with the fingerprint
   of the job's LAST write of it. Before a write the re-read disk row is
   compared with that fingerprint (a mismatch is a user change -> `added-once`,
   sticky) and after it the fingerprint of what was just written is recorded. */

import { randomBytes } from 'node:crypto';
import { NARRATOR_CHARACTER_IDS } from '../analyzer/narrator-identity.js';
import { FEMALE_BUCKET_ID, MALE_BUCKET_ID } from '../analyzer/fold-minor-cast.js';
import type { CharacterOutput, SentenceOutput } from '../handoff/schemas.js';
import { StaleRunEpochError } from '../analyzer/errors.js';
import { currentRunEpochFence, staleRunWriteDropped, type RunEpochFence } from '../store/analysis-run-epoch.js';
import { readJson, writeJsonAtomic } from './state-io.js';
import { onRecheck } from './rename-optional.js';
import { writeJsonAtomicOrdered } from './ordered-write.js';
import { isSeparatedVoice, markDeclineSeparatedVoice } from './separated-voices.js';
import { withCastLock } from './cast-lock.js';
import { withBookLock } from './book-lock.js';
import { applyMergeTombstones, tombstoneKeys } from './merge-tombstones.js';
import { carryEmptiedChapterIds, emptiedChapterIds } from './emptied-chapters.js';
import { ABSENT, UNREADABLE, readJsonWithStatus } from './cast-fingerprint.js';
import { PriorCastUnreadableError } from './prior-cast-error.js';
import { applyStaleLinkPrune, type LinkableCharacter } from './series-reuse-link.js';
import { castJsonPath, castReuseCarryoverJsonPath, manuscriptEditsJsonPath } from './paths.js';
import { rememberEdits, type RememberedEdits } from './edits-read.js';
import { savedVoicesDamaged, setAsideDamagedSavedVoices } from './saved-voices.js';
import { waitingVoicesNoted } from './voice-uuid-fork.js';
import { dropStaleVariants } from './variant-base-rev.js';
import { chaptersWithOtherLines, dropSuggestionsMissed, dropSuggestionsOf } from './script-review-ledger.js';
import {
  followableHistory,
  loadCastIdHistoryRechecked,
  toMatchHistory,
  type CastIdHistoryReadResult,
} from '../store/cast-id-history.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { withCharacterAudio } from '../audio/character-audio.js';
import {
  loadStoredSuggestions,
  pairKey,
  reconcileSuggestionsLocked,
  removeSuggestionPairsLocked,
} from '../store/cast-merge-suggestions.js';
import { dedupePriorCastByName, type DedupeHealOpts, type Retirement } from '../store/merge-analysis-cast.js';
import { buildReservedIds, extendPlan, mintId } from '../store/match-fresh-to-prior.js';
import {
  applyMatchPlan,
  overlayPlanOntoCast,
  remapSentenceIds,
  rerouteDeletedTargets,
  addedOnce,
  genderCorrected,
  userOwnedFingerprint,
  withWrittenGender,
} from '../store/plan-overlay.js';
import type {
  MatchHistory,
  MatchPlan,
  NotSamePersonRecord,
  PriorRow,
  RunAddedLedger,
  StoredSuggestion,
} from '../store/reanalysis-types.js';

type Rows = PriorRow[];
type CastSource = 'cast' | 'carryover' | 'none';
type EditsMarks = { sentences?: unknown; mergedAwayKeys?: unknown; emptiedChapterIds?: unknown };

export interface PriorCastSnapshot {
  rows: Rows;
  source: CastSource;
}

export { PriorCastUnreadableError };

/* #6862 -- absent only when absent at two looks (`onRecheck`): a sync program can hide a file
   for a moment, and here "absent" means the book has no voices. */
const readRecheckingAbsence = async (path: string) =>
  (await onRecheck(async () => {
    const read = await readJsonWithStatus<{ characters?: Rows }>(path);
    return read.status === ABSENT ? null : read;
  })) ?? { value: null, status: ABSENT };

/* #6862 -- the file each analysis run last read this book's rows from, or wrote them to. Nothing
   deletes either file while an analysis is registered (a re-parse, a replaced manuscript, a bundle
   overwrite and a book delete all answer 409), so once the run has seen rows there, "absent" means
   hidden, however long: the run stops instead of writing a cast without those voices. Keyed by the
   run's fence, so a first analysis, and a caller outside a run, claim nothing. */
const rowsSeenIn = new WeakMap<RunEpochFence, 'cast' | 'carryover'>();
function noteRows(source: 'cast' | 'carryover', rows: Rows): void {
  const run = currentRunEpochFence();
  if (run && rows.length > 0) rowsSeenIn.set(run, source);
}
function refuseHidden(source: 'cast' | 'carryover'): void {
  const run = currentRunEpochFence();
  if (run && rowsSeenIn.get(run) === source) {
    throw new PriorCastUnreadableError('unreadable', { savedVoices: source === 'carryover' });
  }
}

/* #6868 -- the runs the user chose "Analyse without the saved voices" for. Keyed by the run's
   fence, so the choice ends with its run. */
const withoutSavedVoices = new WeakSet<RunEpochFence>();
export function allowRunWithoutSavedVoices(): void {
  const run = currentRunEpochFence();
  if (run) withoutSavedVoices.add(run);
}
/* Not for voices this run has read itself: the choice was made about a file that was damaged. */
function mayRunWithoutSavedVoices(): boolean {
  const run = currentRunEpochFence();
  return !!run && withoutSavedVoices.has(run) && rowsSeenIn.get(run) !== 'carryover';
}

/* The run that finishes a cast with characters keeps a damaged file under another name, once that
   cast is on disk and not before: without a cast the next run asks again. Any run does it, also one
   without the choice: the run the choice was made for may have stopped after its first cast write,
   and nobody is asked beside a cast with characters. A failure is logged only: no reader looks at
   the file there, the next run tries again, and a Re-parse keeps it too. */
async function keepDamagedVoicesAside(bookDir: string, written: Rows): Promise<void> {
  if (written.length === 0) return;
  try {
    await setAsideDamagedSavedVoices(bookDir);
  } catch (err) {
    console.warn('[analysis] the damaged cast-reuse-carryover.json could not be renamed yet', err);
  }
}

/** The prior cast: cast.json, otherwise the reuse-carryover a Re-parse left - but
    the carryover is used ONLY when cast.json is absent or has `characters: []`;
    an unreadable, unparseable or wrong-shape cast.json throws
    `PriorCastUnreadableError` (reason `unreadable` | `corrupt`), and so does a
    carryover that cannot be read (#6862, `unreadable`) or is damaged (#6868, `corrupt`,
    unless the user chose to go on without it). A carryover that is absent while `state.json` notes
    voices waiting counts as damaged (#7007): "none" would write a cast without the
    voices that wait in it. Each absent file costs one recheck wait
    (50 ms) under the lock; a cast.json with rows costs none. A file this run has
    already seen rows in is never absent (`refuseHidden`).
    CALLER HOLDS THE CAST LOCK - this is the lock-free inner read (it moved here
    from `readPriorCastForMerge`, which wraps it in the lock). */
export async function readPriorCastLockFree(bookDir: string): Promise<PriorCastSnapshot> {
  const cast = await readRecheckingAbsence(castJsonPath(bookDir));
  if (cast.status === UNREADABLE) throw new PriorCastUnreadableError('unreadable');
  if (cast.status === ABSENT) {
    refuseHidden('cast');
  } else {
    // Read, but not a cast: truncated, not JSON, or no `characters` array.
    if (cast.value === null || typeof cast.value !== 'object' || !Array.isArray(cast.value.characters)) {
      throw new PriorCastUnreadableError('corrupt');
    }
  }
  const fromCast = cast.value?.characters;
  if (fromCast?.length) {
    noteRows('cast', fromCast);
    return { rows: fromCast, source: 'cast' };
  }
  const carry = await readRecheckingAbsence(castReuseCarryoverJsonPath(bookDir));
  if (carry.status === UNREADABLE) throw new PriorCastUnreadableError('unreadable', { savedVoices: true });
  if (carry.status === ABSENT) {
    refuseHidden('carryover');
    /* #7007 -- noted as waiting, and not there. `corrupt` so the user is offered "Analyse
       without the saved voices", the way out for a file that is really gone. */
    if (!mayRunWithoutSavedVoices() && (await waitingVoicesNoted(bookDir))) {
      throw new PriorCastUnreadableError('corrupt', { savedVoices: true });
    }
  } else if (savedVoicesDamaged(carry.value)) {
    if (!mayRunWithoutSavedVoices()) throw new PriorCastUnreadableError('corrupt', { savedVoices: true });
    return { rows: [], source: 'none' };
  }
  const fromCarryover = carry.value?.characters;
  /* #4040 — a reparse carries no emotion variant whose base was redesigned
     since: the merge would write it back into the fresh cast.json. */
  if (fromCarryover) {
    noteRows('carryover', fromCarryover);
    return { rows: await dropStaleVariants(fromCarryover), source: 'carryover' };
  }
  return { rows: [], source: 'none' };
}

/* #4031 A11 - what the run-start identical-name heal must not settle: the
   book's open merge suggestions and its "not the same person" dismissals. An
   unreadable suggestions file switches the heal OFF for the run (logged
   server-side only - the error text can carry the workspace path): a heal must
   never merge across a decision it cannot read. So does a history that is busy at
   both looks (#6862). A damaged one yields no dismissals ("undetermined", not
   evidence) rather than refusing every heal.
   Called INSIDE the cast lock by `materialisePriorAtRunStart`, the run start of
   both analysis jobs. */
export async function readHealOpts(
  bookDir: string | undefined,
  skipIds: ReadonlySet<string> = new Set(),
): Promise<DedupeHealOpts> {
  if (!bookDir) return { openSuggestions: [], notSamePerson: [], skipIds };
  let openSuggestions: StoredSuggestion[];
  try {
    openSuggestions = await loadStoredSuggestions(bookDir);
  } catch (err) {
    console.warn(
      `[analysis] run-start name heal skipped - cast-merge-suggestions.json could not be read: ${(err as Error)?.message ?? err}`,
    );
    return { openSuggestions: [], notSamePerson: [], skipIds, healDisabled: true };
  }
  const history = await loadCastIdHistoryRechecked(bookDir);
  return {
    openSuggestions,
    notSamePerson: toMatchHistory(history).notSamePerson,
    skipIds,
    healDisabled: history.busy,
  };
}

/* #4031 - "has the user declined this pair?" for the dedup suggestions, read off
   cast.json's `notLinkedTo` edges (a dismissal writes one on each row). SAME-BOOK
   ONLY: an edge naming `bookId` counts, a cross-book edge never does (a series'
   other book can carry a row with the same slug id). A legacy string entry, or
   an object entry with no `bookId`, counts as same-book (Task 1's
   `inheritedDeclines` convention). */
export function sameBookDeclinePredicate(
  characters: ReadonlyArray<{ id: string; notLinkedTo?: Array<string | { bookId?: string; characterId: string }> }>,
  bookId: string | undefined,
): (a: string, b: string) => boolean {
  const linked = new Set<string>();
  for (const c of characters) {
    for (const e of c.notLinkedTo ?? []) {
      if (typeof e !== 'string' && e.bookId !== undefined && e.bookId !== bookId) continue;
      linked.add(`${c.id}\u0000${typeof e === 'string' ? e : e.characterId}`);
    }
  }
  return (a, b) => linked.has(`${a}\u0000${b}`) || linked.has(`${b}\u0000${a}`);
}

const isNarratorId = (id: string): boolean => NARRATOR_CHARACTER_IDS.includes(id);

/* The mid-run re-read (snapshot and persist). Absent (at two looks, #6862: a hidden
   cast.json would lose every row the plan does not add) is an empty cast only for a
   run that has seen no rows in it (`refuseHidden`); a file
   that parses but has no `characters` array is shape-corrupt and throws, the same
   refusal as the run start's (`readPriorCastLockFree`) - overlaying onto `[]`
   would overwrite every user row (#4031 final review I1). Bytes that do not
   parse (a zero-byte or torn file) are the same `corrupt`, so the snapshot's
   early stop and the curated terminal apply to them too (PR #4103 pass 1 M1). */
async function readCurrentCast(bookDir: string): Promise<Rows> {
  let cast: { characters?: Rows } | null;
  try {
    cast = await onRecheck(() => readJson<{ characters?: Rows }>(castJsonPath(bookDir)));
  } catch (err) {
    if (err instanceof SyntaxError) throw new PriorCastUnreadableError('corrupt', { midRun: true });
    throw err;
  }
  if (cast === null) {
    refuseHidden('cast');
    return [];
  }
  if (typeof cast !== 'object' || !Array.isArray(cast.characters)) {
    throw new PriorCastUnreadableError('corrupt', { midRun: true });
  }
  noteRows('cast', cast.characters);
  return cast.characters;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Rule 11 for a ledger the overlay does not maintain itself. Three callers:
    `materialise`'s own, the other job's `mainLedger` (snapshot and persist), and the
    reject-edge heal after a persist (analysis.ts `applyPlannedPersistOutcome`). Per
    `run-owned` entry whose row was on
    disk: a row that no longer matches the fingerprint of the job's last write was
    changed by the user -> `added-once`; a row this write dropped -> `added-once`
    (never re-added); a row this write changed keeps `run-owned` (its `by` tag too) with the
    fingerprint of what was just written. A row this write leaves alone keeps its
    entry. #6889: a gender this write changed is recorded on the entry, `added-once` or not.
    Returns a new ledger. */
export function refreshLedger(ledger: RunAddedLedger, before: Rows, after: Rows): RunAddedLedger {
  const out: RunAddedLedger = { ...ledger };
  const was = new Map(before.map((r) => [r.id, r]));
  const now = new Map(after.map((r) => [r.id, r]));
  for (const [id, entry] of Object.entries(ledger)) {
    const prev = was.get(id);
    if (!prev) continue;
    const next = now.get(id);
    const e = next ? withWrittenGender(entry, prev, next) : entry;
    if (e.state !== 'run-owned') {
      out[id] = e;
      continue;
    }
    if (!next || userOwnedFingerprint(prev) !== e.fp) {
      out[id] = addedOnce(e);
      continue;
    }
    const fp = userOwnedFingerprint(next);
    if (fp !== e.fp) out[id] = { ...e, fp };
  }
  return out;
}

/** Exact id, or a user/heal/analyzer `supersededBy` chain to a live survivor;
    never a normalised-id guess, and never through a catch-all key (R53,
    `followableHistory`). `null` = not on disk and not merged away. */
function makeResolve(current: Rows, history: CastIdHistoryReadResult): (id: string) => string | null {
  const resolver = buildCastResolver(current, followableHistory(history.history));
  return (id) => {
    const r = resolver.resolve(id);
    return r && (r.via === 'exact' || r.via === 'history') ? r.character.id : null;
  };
}

function declinedPredicate(
  characters: ReadonlyArray<{ id: string; notLinkedTo?: Array<string | { bookId?: string; characterId: string }> }>,
  bookId: string | undefined,
  notSamePerson: ReadonlyArray<NotSamePersonRecord>,
): (a: string, b: string) => boolean {
  const edges = sameBookDeclinePredicate(characters, bookId);
  const records = new Set(notSamePerson.map((r) => `${r.a}\u0000${r.b}`));
  return (a, b) => {
    const k = pairKey(a, b);
    return edges(a, b) || records.has(`${k.a}\u0000${k.b}`);
  };
}

/* Item 12 (defence in depth): a `new` decision whose id is live on disk but not
   in the run's ledger would overwrite a row some route created after the plan
   was made. Re-mint it (`<raw>-n<k>`, or the run-unique form on a degraded
   history) and report the id change. Pure. */
function remintCollisions<C extends { id: string }>(a: {
  plan: MatchPlan;
  roster: ReadonlyArray<C>;
  current: Rows;
  ledger: RunAddedLedger;
  /** The other job's ledger (R2): its keys are run rows, not strangers. */
  mainLedger?: RunAddedLedger;
  history: MatchHistory;
}): { plan: MatchPlan; roster: C[]; idMap: Record<string, string> } {
  const live = new Set(a.current.map((r) => r.id));
  const colliding = new Map<string, string>(); // live new id -> a raw id to mint from
  for (const d of Object.values(a.plan.decisions)) {
    if (d.kind === 'new' && live.has(d.id) && !a.ledger[d.id] && !a.mainLedger?.[d.id] && !colliding.has(d.id)) {
      colliding.set(d.id, d.rawId);
    }
  }
  if (colliding.size === 0) return { plan: a.plan, roster: [...a.roster], idMap: {} };
  const taken = buildReservedIds({ prior: a.current, history: a.history, plan: a.plan });
  for (const c of a.roster) taken.add(c.id);
  const mode = a.history.status === 'degraded' ? ({ kind: 'run', runToken: a.plan.runToken } as const) : ({ kind: 'lowest' } as const);
  const idMap: Record<string, string> = {};
  for (const [oldId, raw] of [...colliding].sort(([x], [y]) => x.localeCompare(y))) {
    const fresh = mintId(raw, taken, mode);
    taken.add(fresh);
    idMap[oldId] = fresh;
  }
  const decisions = Object.fromEntries(
    Object.entries(a.plan.decisions).map(([k, d]) =>
      d.kind === 'new' && Object.hasOwn(idMap, d.id) ? [k, { ...d, id: idMap[d.id], minted: true }] : [k, d],
    ),
  );
  return {
    plan: { ...a.plan, decisions },
    roster: a.roster.map((c) => (Object.hasOwn(idMap, c.id) ? { ...c, id: idMap[c.id] } : c)),
    idMap,
  };
}

/** The suggestions with every id run through `idMap` (a re-mint). */
function remapSuggestions(list: ReadonlyArray<StoredSuggestion>, idMap: Readonly<Record<string, string>>): StoredSuggestion[] {
  if (Object.keys(idMap).length === 0) return [...list];
  const m = (id: string): string => (Object.hasOwn(idMap, id) ? idMap[id] : id);
  return list.map((s) => {
    const { a, b } = pairKey(m(s.sourceId), m(s.targetId));
    return {
      ...s,
      sourceId: m(s.sourceId),
      targetId: m(s.targetId),
      a,
      b,
      ...(s.newRow !== undefined ? { newRow: m(s.newRow) } : {}),
      ...(s.candidate !== undefined ? { candidate: m(s.candidate) } : {}),
    };
  });
}

/* #6601 -- the name heal can carry a "Don't reuse" mark onto a row whose voice record is a
   stamp without the decline flag. Flag it, so the voice still reads as a "Don't reuse" one when
   this book cannot be read. A voice with no record is an ordinary shared one and gets none.
   `undo` takes back each flag it set, for a later flag or the cast write that fails. */
export async function flagCarriedDeclines(before: Rows, after: Rows, undo: Array<() => Promise<void>>): Promise<void> {
  const marks = (row: object | undefined): string[] =>
    (row as { declinedVoiceFrom?: string[] } | undefined)?.declinedVoiceFrom ?? [];
  const carried = new Set<string>();
  for (const row of after) {
    const { voiceUuid } = row as { voiceUuid?: string };
    const had = marks(before.find((c) => c.id === row.id));
    if (voiceUuid && !marks(row).every((id) => had.includes(id))) carried.add(voiceUuid);
  }
  /* #6715 -- a record hidden for a moment must not skip the flag: all, then the missing once more. */
  const found = new Set<string>();
  await onRecheck(async () => {
    await Promise.all(
      [...carried].map(async (u) => {
        if (!found.has(u) && (await isSeparatedVoice(u))) found.add(u);
      }),
    );
    return found.size === carried.size;
  });
  for (const voiceUuid of found) {
    const u = await markDeclineSeparatedVoice(voiceUuid);
    if (u) undo.push(u);
  }
}

/** Run start. Under the cast lock: re-read the prior (cast.json, else the
    carryover) -> prune the stale reuse links named by `staleLinkKeys` -> heal
    identical-name duplicates (re-reading the open suggestions and the dismissals
    HERE, inside the lock) -> write once -> add the heal's questions (#6889). A carryover is materialised into
    cast.json in the same write, so every later re-read has a file. Returns the
    healed prior, the heal's retirements (the caller records them, kind `heal`,
    after the lock) and the refreshed rule-11 ledger (R1). */
export async function materialisePriorAtRunStart(a: {
  bookDir: string;
  bookId?: string;
  staleLinkKeys: ReadonlySet<string>;
  runOwnedIds: ReadonlySet<string>;
  ledger: RunAddedLedger;
}): Promise<{
  prior: Rows;
  healRetirements: Retirement[];
  healDropped: Array<{ id: string; name?: string; voiceState?: string }>;
  source: CastSource;
  ledger: RunAddedLedger;
}> {
  const fence = currentRunEpochFence(); // #3437: captured synchronously, before the lock
  return withCastLock(a.bookDir, async () => {
    if (staleRunWriteDropped(fence, 'run-start heal cast.json')) throw new StaleRunEpochError();
    const snap = await readPriorCastLockFree(a.bookDir);
    const before = snap.rows;
    let rows: Rows = JSON.parse(JSON.stringify(before));
    // cast.json rows are JSON cast records, a superset of the linker's slice.
    await applyStaleLinkPrune(rows as unknown as LinkableCharacter[], a.staleLinkKeys);
    let healRetirements: Retirement[] = [];
    let healDropped: Array<{ id: string; name?: string; voiceState?: string }> = [];
    let questions: StoredSuggestion[] = [];
    if (rows.length > 1) {
      const opts = await readHealOpts(a.bookDir, a.runOwnedIds);
      const pruned = rows;
      const healed = await withCharacterAudio(a.bookDir, pruned, undefined, (hasAudio) =>
        dedupePriorCastByName(pruned, a.bookId, { ...opts, hasAudio, userGender: (c) => genderCorrected(a.ledger[c.id], c) }),
      );
      rows = healed.cast;
      questions = healed.questions;
      healRetirements = healed.retirements;
      healDropped = healed.dropped;
    }
    const changed = snap.source === 'carryover' ? rows.length > 0 : !sameJson(rows, before);
    /* Recorded before the mark lands, as a decline does. */
    const undo: Array<() => Promise<void>> = [];
    try {
      await flagCarriedDeclines(before, rows, undo);
      if (changed) {
        await writeJsonAtomic(castJsonPath(a.bookDir), { characters: rows });
        noteRows('cast', rows);
      }
    } catch (e) {
      for (const u of undo) await u();
      throw e;
    }
    if (questions.length > 0) {
      /* Advisory, as at the snapshot. Without it the rows are still apart, so the next run start
         asks again. */
      try {
        const history = toMatchHistory(await loadCastIdHistoryRechecked(a.bookDir));
        await reconcileSuggestionsLocked(a.bookDir, {
          add: questions,
          liveIds: new Set(rows.map((c) => c.id)),
          supersededBy: history.supersededBy,
          declined: declinedPredicate(rows, a.bookId, history.notSamePerson),
        });
      } catch (err) {
        console.warn('[analysis] failed to write merge suggestions at the run start', err);
      }
    }
    return {
      prior: rows,
      healRetirements,
      healDropped,
      source: snap.source,
      ledger: refreshLedger(a.ledger, before, rows),
    };
  });
}

/** The catch-all buckets (`unknown-male` / `unknown-female`) the user merged away: R56's render-only
    `supersededBy` record names one, and the cast holds no row of it. A row of it that is this run's own
    untouched placeholder (`run-owned`, fingerprint unchanged) does not count as held. The ONE predicate
    behind both the plan snapshot (which writes no placeholder of such a bucket, so a stopped run leaves
    none for the next job to carry) and the persist (which adds one only when the run's sentences give it a
    line). The `degraded` check is defensive: a degraded read already carries an empty `supersededBy`. */
function mergedAwayBuckets(
  current: ReadonlyArray<{ id: string } & Record<string, unknown>>,
  historyRead: Awaited<ReturnType<typeof loadCastIdHistoryRechecked>>,
  ledger: RunAddedLedger,
): Set<string> {
  const ownPlaceholder = (row: (typeof current)[number]): boolean => {
    const entry = ledger[row.id];
    return entry?.state === 'run-owned' && userOwnedFingerprint(row) === entry.fp;
  };
  return new Set(
    [MALE_BUCKET_ID, FEMALE_BUCKET_ID].filter(
      (id) =>
        historyRead.status !== 'degraded' &&
        Object.hasOwn(historyRead.history.supersededBy, id) &&
        !current.some((r) => r.id === id && !ownPlaceholder(r)),
    ),
  );
}

/** An interim snapshot. Under the cast lock: re-read cast.json and the history
    -> re-reserve against that cast and re-mint any `new` id that went live on
    disk since the plan was made (item 12) -> overlay (`snapshot`) -> write
    cast.json -> add the run's suggestions. `roster` is the PLAN-APPLIED roster
    (R29). The caller patches the cache `{ ledger, runAddedPairs, decisions }`
    (and, for a re-mint, `remapCharacterIds: idMap`) AFTER this returns: cast.json
    is written first. `mainLedger` (R2, the subset job) is the stopped main run's
    cached `addedRows`; rule 11 is applied to it for every row this write
    touches and the refreshed copy is returned. */
export async function writePlanSnapshot<C extends { id: string }>(a: {
  bookDir: string;
  bookId?: string;
  roster: ReadonlyArray<C>;
  plan: MatchPlan;
  ledger: RunAddedLedger;
  runSuggestions: StoredSuggestion[];
  mainLedger?: RunAddedLedger;
}): Promise<{
  ledger: RunAddedLedger;
  mainLedger?: RunAddedLedger;
  plan: MatchPlan;
  idMap: Record<string, string>;
  addedPairs: Array<[string, string]>;
}> {
  const fence = currentRunEpochFence(); // #3437: captured synchronously, before the lock
  return withCastLock(a.bookDir, async () => {
    if (staleRunWriteDropped(fence, 'plan snapshot cast.json')) throw new StaleRunEpochError();
    const current = await readCurrentCast(a.bookDir);
    const historyRead = await loadCastIdHistoryRechecked(a.bookDir);
    const history = toMatchHistory(historyRead);
    /* #5232: no placeholder of a bucket the user merged away (see `mergedAwayBuckets`). */
    const mergedBuckets = mergedAwayBuckets(current, historyRead, a.ledger);
    const re = remintCollisions({
      plan: a.plan,
      roster: mergedBuckets.size ? a.roster.filter((c) => !mergedBuckets.has(c.id)) : a.roster,
      current,
      ledger: a.ledger,
      mainLedger: a.mainLedger,
      history,
    });
    const ov = await withCharacterAudio(a.bookDir, current, historyRead, (hasAudio) =>
      overlayPlanOntoCast({
        current,
        roster: re.roster,
        plan: re.plan,
        resolve: makeResolve(current, historyRead),
        historyStatus: history.status,
        ledger: a.ledger,
        otherLedger: a.mainLedger,
        currentBookId: a.bookId,
        mode: 'snapshot',
        hasAudio,
      }),
    );
    const characters = ov.characters as Rows;
    if (!sameJson(characters, current)) {
      await writeJsonAtomic(castJsonPath(a.bookDir), { characters });
      noteRows('cast', characters);
    }

    /* Advisory, like the persist's: cast.json has already landed, so a suggestions
       fault must not throw away the ledger/plan/idMap the caller patches into the
       cache (the next snapshot would re-mint this run's rows). */
    let addedPairs: Array<[string, string]> = [];
    try {
      const storedBefore = new Set((await loadStoredSuggestions(a.bookDir)).map((s) => `${s.a}\u0000${s.b}`));
      await reconcileSuggestionsLocked(a.bookDir, {
        add: remapSuggestions(a.runSuggestions, re.idMap),
        liveIds: new Set(characters.map((c) => c.id)),
        supersededBy: history.supersededBy,
        declined: declinedPredicate(characters, a.bookId, history.notSamePerson),
      });
      addedPairs = (await loadStoredSuggestions(a.bookDir))
        .filter((s) => !storedBefore.has(`${s.a}\u0000${s.b}`))
        .map((s) => [s.a, s.b]);
    } catch (err) {
      console.warn('[analysis] failed to write merge suggestions at the plan snapshot', err);
    }

    return {
      ledger: ov.ledger,
      ...(a.mainLedger ? { mainLedger: refreshLedger(a.mainLedger, current, characters) } : {}),
      plan: re.plan,
      idMap: re.idMap,
      addedPairs,
    };
  });
}

export interface PersistOutcome {
  characters: Array<{ id: string } & Record<string, unknown>>;
  sentences: SentenceOutput[];
  /** Join retirements (`raw -> target`, kind `analyzer`) for the caller to record
      AFTER the cast lock is released. Empty for a drift-refused persist. */
  retirements: Retirement[];
  plan: MatchPlan;
  deletedTargets: string[];
  unresolved: string[];
  carriedForward: Array<{ id: string; name?: string }>;
  ledger: RunAddedLedger;
  mainLedger?: RunAddedLedger;
  droppedRunAdded: string[];
  /** This run's id changes (item 12 re-mints and the plan application), for the
      caller's cache patch (`remapCharacterIds`). */
  idMap: Record<string, string>;
  /** Saved script-review suggestions removed because their chapter got other lines (#7130). */
  suggestionsRemoved: number;
}

/** What `persistPlannedCast` throws when the manuscript-edits write fails AFTER
    cast.json landed: the computed outcome rides on the error so the caller can
    still record the retirements and patch the cache. */
export type PersistOutcomeError = Error & { persistOutcome?: PersistOutcome };

/** The run's terminal write. A `LockAcquisitionTimeoutError` from the cast lock
    propagates untouched (nothing was written); a failed edits write rethrows with
    `persistOutcome` attached (see `PersistOutcomeError`). Under the cast lock:
    1. re-read cast.json and the history;
    2. re-mint colliding `new` ids (item 12), then `extendPlan` over every roster
       row the plan does not cover (rows created after Phase 0b, e.g. the fold's
       buckets) - the WHOLE roster handed in is planned, so the persist-mode
       overlay never meets an undecided row;
    3. re-resolve every plan target through the current history (exact | history);
    4. overlay (`persist`), remap this run's sentences (narrator -> the prior
       narrator id, a merged-away target -> its survivor, a re-mint -> its new id;
       a narrator-id speaker with no live target -> the narrator row the overlay
       wrote, #4100: the narrator is exempt from rule 13),
       reroute lines of a deleted target to the book's narrator;
    5. under the `book` lock, nested: read the merge tombstones from
       manuscript-edits.json and fold them into the run's sentences, recount
       (a narrator row the overlay re-created on a drift-refused persist included),
       write cast.json, then write manuscript-edits.json (tombstones carried);
    6. reconcile the suggestions.
    `driftRefused`: only step 5 runs (cast.json is left byte-for-byte alone, except that a
    missing narrator row the overlay re-created is appended, #4100) and
    the run's added suggestion pairs are removed. `roster` is the PLAN-APPLIED
    roster (R29). `mainLedger` (R2) is the other job's ledger, refreshed for every
    row this write touches. */
export async function persistPlannedCast(a: {
  bookDir: string;
  bookId?: string;
  plan: MatchPlan;
  roster: CharacterOutput[];
  sentences: SentenceOutput[];
  ledger: RunAddedLedger;
  runSuggestions: StoredSuggestion[];
  runAddedPairs: Array<[string, string]>;
  driftRefused: boolean;
  mainLedger?: RunAddedLedger;
  /** #6933 - the run's memory of the edits: read when the file is absent, updated on a write. */
  remembered?: RememberedEdits;
  /** #6889 - the analyzer rows before the dedup (see `overlayPlanOntoCast`). */
  analysed?: ReadonlyArray<{ id: string; name: string; into: string }>;
}): Promise<PersistOutcome> {
  const fence = currentRunEpochFence(); // #3437: captured synchronously, before the lock
  return withCastLock(a.bookDir, async () => {
    /* This ONE check also covers the manuscript-edits.json write nested below, with no check of
       its own: Start fresh takes the cast lock (`readPriorCastForMerge`) BEFORE its book-locked
       `rm` of that file, so once this run is inside the cast lock past this check, Start fresh's
       rm cannot land between the check and the edits write. Moving Start fresh's rm ahead of its
       cast-lock read would void this: the edits write would then need its own check. */
    if (staleRunWriteDropped(fence, 'persist cast.json')) throw new StaleRunEpochError();
    const current = await readCurrentCast(a.bookDir);
    const historyRead = await loadCastIdHistoryRechecked(a.bookDir);
    const history = toMatchHistory(historyRead);
    const resolve = makeResolve(current, historyRead);

    /* #5232: a fold bucket the user merged away (R53: the cast no longer holds it, and R56's render-only
       `supersededBy` record names it) that this run's sentences give no line is not added. A non-fresh
       run replays the saved edits, so the bucket comes back in the roster with no line; adding it would
       write an empty row and displace the merge's record. A bucket the run gives lines (a re-attributed
       chapter) is added as before, and so is a line-less one with no merge record (the fold's own, R4).
       The plan snapshots (`writePlanSnapshot`: the main job's Phase 0b and the subset job's snapshots, its
       finalise and its Phase-0a ones) skip the same buckets through the same `mergedAwayBuckets`, so a run
       stopped after its snapshot leaves no placeholder of one for the next job to carry. "The cast no
       longer holds it" still ignores a run-owned placeholder of the bucket that an earlier snapshot left on
       disk (its history read was degraded, or code from before #5232 wrote it): a later main job reads it
       through the cache's `addedRows`, and the overlay's run-owned drop removes it here. */
    const spoken = new Set(a.sentences.map((s) => s.characterId));
    const mergedBuckets = mergedAwayBuckets(current, historyRead, a.ledger);
    const roster = mergedBuckets.size
      ? a.roster.filter((c) => !mergedBuckets.has(c.id) || spoken.has(c.id))
      : a.roster;
    const re = remintCollisions({
      plan: a.plan,
      roster,
      current,
      ledger: a.ledger,
      mainLedger: a.mainLedger,
      history,
    });
    const covered = new Set<string>();
    const outputs = new Set<string>();
    for (const [raw, d] of Object.entries(re.plan.decisions)) {
      covered.add(raw);
      outputs.add(d.kind === 'join' ? d.priorId : d.id);
    }
    for (const id of outputs) covered.add(id);
    // R49 (PR #4103 pass 2 P2-1): a fold bucket is covered only by a decision that outputs
    // its own id. Its raw key decided for another id (a merge's re-target in an older
    // cache) is stale, and `extendPlan` re-plans it under its own id.
    const uncovered = re.roster.filter((c) =>
      c.id === MALE_BUCKET_ID || c.id === FEMALE_BUCKET_ID ? !outputs.has(c.id) : !covered.has(c.id),
    );
    const uncoveredIds = new Set(uncovered.map((c) => c.id));
    let plan = re.plan;
    if ([...uncoveredIds].some((id) => Object.hasOwn(plan.decisions, id))) {
      const decisions = { ...plan.decisions };
      for (const id of uncoveredIds) delete decisions[id];
      plan = { ...plan, decisions };
    }
    if (uncovered.length > 0) {
      let openSuggestions: StoredSuggestion[] = [];
      try {
        openSuggestions = await loadStoredSuggestions(a.bookDir);
      } catch (err) {
        // Unreadable: carry on without open questions (a row can then only be planned
        // as a new one), but say so - same as the run-start heal. Server-side only.
        console.warn(
          `[analysis] persist planned new rows without the open suggestions - cast-merge-suggestions.json could not be read: ${(err as Error)?.message ?? err}`,
        );
      }
      plan = extendPlan(plan, {
        fresh: uncovered.map((c) => ({ id: c.id, name: c.name, aliases: c.aliases, gender: c.gender })),
        prior: current,
        history,
        openSuggestions,
        reservedIds: buildReservedIds({ prior: current, history, plan }),
        runToken: randomBytes(4).toString('hex'),
        currentBookId: a.bookId,
        landed: new Set(re.roster.filter((c) => !uncoveredIds.has(c.id)).map((c) => c.id)),
      });
    }

    /* Apply the plan ONLY to the rows `extendPlan` just planned. The covered rows
       are already in plan-applied ids, and re-applying the whole plan to them is
       wrong: a joined row's id is a PRIOR id that can also be the raw key of a
       different `new` decision, which would collapse the two rows. */
    const addedDecisions = Object.fromEntries(
      Object.entries(plan.decisions).filter(([raw]) => uncoveredIds.has(raw)),
    );
    const applied = applyMatchPlan(uncovered, { ...plan, decisions: addedDecisions }, current);
    const finalRoster = [...re.roster.filter((c) => !uncoveredIds.has(c.id)), ...applied.characters];
    const idMap: Record<string, string> = { ...re.idMap, ...applied.idMap };
    let sentences = remapSentenceIds(remapSentenceIds(a.sentences, re.idMap), applied.idMap);

    const ov = await withCharacterAudio(a.bookDir, current, historyRead, (hasAudio) =>
      overlayPlanOntoCast({
        current,
        roster: finalRoster,
        plan,
        resolve,
        historyStatus: history.status,
        ledger: a.ledger,
        otherLedger: a.mainLedger,
        currentBookId: a.bookId,
        mode: 'persist',
        hasAudio,
        analysed: a.analysed,
      }),
    );

    if (ov.unresolved.length > 0) {
      // Server-side only: ids, never a path. A merge cannot be told from a delete without the history.
      console.warn(
        `[analysis] ${ov.unresolved.length} plan target(s) are gone from the cast (merged or deleted mid-run) and cast-id-history.json could not be read, so their lines stay on those ids: ${ov.unresolved.join(', ')}`,
      );
    }

    // Sentence ids -> the ids the cast now holds. A row this write adds is live after
    // it, so its lines stay on it: a stale history key on its id never moves them (PR
    // #4103 pass 1 O1; a legacy fold-bucket key is not followed at all, R53).
    const currentIds = new Set(current.map((r) => r.id));
    const addedNow = new Set(ov.characters.map((c) => c.id).filter((id) => !currentIds.has(id)));
    const narratorId = ov.characters.map((c) => c.id).find(isNarratorId) ?? 'narrator';
    const toFinal: Record<string, string> = {};
    for (const id of new Set(sentences.map((s) => s.characterId))) {
      if (addedNow.has(id)) continue;
      const d = isNarratorId(id) ? plan.decisions[id] : undefined;
      const target = d?.kind === 'join' ? resolve(d.priorId) : resolve(id);
      if (target && target !== id) toFinal[id] = target;
      // A narrator-id speaker with no live target goes to the narrator row the overlay wrote (#4100).
      else if (!target && isNarratorId(id) && narratorId !== id) toFinal[id] = narratorId;
    }
    sentences = remapSentenceIds(sentences, toFinal);
    sentences = rerouteDeletedTargets(sentences, new Set(ov.deletedTargets), narratorId);

    /* The `book` lock opens BEFORE the recount: the tombstone fold changes the
       sentences `lines`/`scenes` are counted from, so the read, the fold, the
       cast.json write and the edits write are one span (cast -> book). */
    const retirements: Retirement[] = [];
    /* A failed edits write must not discard what the caller needs after cast.json
       has landed (retirements, ledger, idMap): park it, finish the suggestions step,
       and rethrow it carrying the outcome (`persistOutcome`). */
    let editsErr: unknown = null;
    let suggestionsRemoved = 0;
    const writeSpan = async (): Promise<Rows> => {
      // Absent = what the run remembers (#6933), and no tombstones only when it remembers nothing;
      // an unreadable or malformed file throws before anything is written.
      const onDisk =
        (await readJson<EditsMarks>(manuscriptEditsJsonPath(a.bookDir))) ?? a.remembered?.content ?? null;
      const mergedAwayKeys = tombstoneKeys(onDisk);
      const emptied = emptiedChapterIds(onDisk); // #5319
      if (mergedAwayKeys) sentences = applyMergeTombstones(sentences, mergedAwayKeys);
      /* #7130 -- before the first write, so a failure here leaves the whole persist undone. Speakers
         are not compared: a cast change renames them in chapters this run did not analyse. */
      const changed = chaptersWithOtherLines(onDisk?.sentences, sentences);
      suggestionsRemoved = await dropSuggestionsOf(a.bookDir, a.bookId, changed);

      // A drift-refused persist leaves cast.json alone except for one thing (#4100): when the
      // re-read cast holds no narrator-id row and the overlay produced one, that row is appended.
      const recreated = a.driftRefused
        ? (ov.characters as Rows).find((c) => isNarratorId(c.id) && !currentIds.has(c.id))
        : undefined;
      const countLines = (c: Rows[number]): Rows[number] => {
        const mine = sentences.filter((s) => s.characterId === c.id);
        return { ...c, lines: mine.length, scenes: new Set(mine.map((s) => s.chapterId)).size };
      };
      const finalChars = a.driftRefused
        ? recreated
          ? [...current, countLines(recreated)]
          : current
        : (ov.characters as Rows).map((c) => (sentences.length === 0 ? c : countLines(c)));

      if (a.driftRefused && recreated) {
        await writeJsonAtomic(castJsonPath(a.bookDir), { characters: finalChars });
      }
      if (!a.driftRefused && !sameJson(finalChars, current)) {
        await writeJsonAtomic(castJsonPath(a.bookDir), { characters: finalChars });
      }
      await keepDamagedVoicesAside(a.bookDir, finalChars);
      if (!a.driftRefused) {
        const live = new Set([...current.map((r) => r.id), ...finalChars.map((r) => r.id)]);
        const seen = new Set<string>();
        const candidates: Retirement[] = [];
        for (const d of Object.values(plan.decisions)) {
          // The narrator join is structural ('narrator' -> the prior narrator id), never a retirement.
          if (d.kind !== 'join' || d.rawId === d.priorId || isNarratorId(d.rawId)) continue;
          if (live.has(d.rawId) || seen.has(d.rawId) || Object.hasOwn(history.supersededBy, d.rawId)) continue;
          const to = resolve(d.priorId);
          if (!to || to === d.rawId) continue;
          seen.add(d.rawId);
          candidates.push({ from: d.rawId, to });
        }
        if (history.status === 'degraded') {
          // Spec: with an unreadable history, retirements are skipped and logged.
          if (candidates.length) {
            console.warn(
              `[analysis] ${candidates.length} character-id retirement(s) skipped - cast-id-history.json could not be read`,
            );
          }
        } else {
          retirements.push(...candidates);
        }
      }

      const carried = carryEmptiedChapterIds(emptied, sentences); // #5319
      try {
        const written = {
          sentences,
          ...(mergedAwayKeys ? { mergedAwayKeys } : {}),
          ...(carried ? { emptiedChapterIds: carried } : {}),
        };
        await writeJsonAtomicOrdered(manuscriptEditsJsonPath(a.bookDir), written);
        rememberEdits(a.remembered, written);
        suggestionsRemoved += await dropSuggestionsMissed(a.bookDir, a.bookId, changed);
      } catch (err) {
        editsErr = err ?? new Error('manuscript-edits.json write failed');
      }
      return finalChars;
    };
    const finalChars = await (a.bookId ? withBookLock(a.bookId, writeSpan) : writeSpan());

    try {
      if (a.driftRefused) {
        await removeSuggestionPairsLocked(a.bookDir, a.runAddedPairs);
      } else {
        await reconcileSuggestionsLocked(a.bookDir, {
          add: remapSuggestions(a.runSuggestions, idMap),
          liveIds: new Set(finalChars.map((c) => c.id)),
          supersededBy: history.supersededBy,
          declined: declinedPredicate(finalChars, a.bookId, history.notSamePerson),
        });
      }
    } catch (err) {
      // Advisory: the cast and the edits already landed; a suggestions-file fault
      // must not fail a completed persist (and no lock is taken here to time out).
      console.warn('[analysis] failed to write merge suggestions', err);
    }

    const outcome: PersistOutcome = {
      characters: finalChars,
      sentences,
      retirements,
      plan,
      deletedTargets: ov.deletedTargets,
      unresolved: ov.unresolved,
      carriedForward: ov.carriedForward,
      ledger: a.driftRefused ? a.ledger : ov.ledger,
      ...(a.mainLedger
        ? { mainLedger: a.driftRefused ? a.mainLedger : refreshLedger(a.mainLedger, current, finalChars) }
        : {}),
      droppedRunAdded: a.driftRefused ? [] : ov.droppedRunAdded,
      idMap,
      suggestionsRemoved,
    };
    if (editsErr !== null) {
      if (typeof editsErr === 'object') (editsErr as PersistOutcomeError).persistOutcome = outcome;
      throw editsErr;
    }
    return outcome;
  });
}
