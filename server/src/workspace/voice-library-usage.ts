/* fs-38 Wave 1, Task 5 — voice-library usage scan + reference clearing.

   DELETE /api/voice-library/:voiceUuid needs to know, before erasing
   anything, which cast characters (across every book in the workspace)
   currently reference the voice — so the route can report it and require
   an explicit confirm. Reuses the SAME books/ directory-walk shape as
   `routes/voices.ts`'s `aggregateVoices` (author/series/title), but it takes
   every book with a cast, confirmed or not, and every book that waits to be
   analysed again (its rows are in cast-reuse-carryover.json), and reads far
   less: no voice aggregation, no sample-cache lookups, just a scan for the rows
   that use the voice (`withoutLibraryVoice`). */

import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  BOOKS_ROOT,
  castJsonPath,
  castReuseCarryoverJsonPath,
  manuscriptEditsJsonPath,
  stateJsonPath,
} from './paths.js';
import { writeJsonAtomic } from './state-io.js';
import { cachePath } from '../store/analysis-cache.js';
import { withCastLock } from './cast-lock.js';
import { bookMoveState, withBookOp } from './book-op-lock.js';
import { readStateJsonWithRecovery } from './state-migrate.js';
import { assertBookDirStillThere, beginMoveGuard, listDirsStrict, ScanBlindError } from './scan-blind.js';
import { OR_DELETE_IF_IMPORTED, REPLACE_DAMAGED_BOOK } from '../routes/failure-remediations.js';
import { SavedVoicesDamagedError } from './saved-voices.js';
import { readHeldCast, wasAnalysed } from './voice-uuid-fork.js';
import { waitingVoicesHidden, WaitingVoicesHiddenError } from './voices-waiting.js';
import { findManuscriptFile } from './scan.js';
import { castLeftProof } from './had-cast.js';
import {
  hasSlot,
  withoutDeadSlots,
  withoutQwenSlot,
  withoutSpentOwnMark,
} from './borrowed-voice-link.js';
import { ABSENT_RECHECK_MS, onRecheck } from './rename-optional.js';
import { markDuplicateBookIds, newWalkTrack, refuseIfMoveHidAnyBook, type WalkTrack } from './move-relist.js';
import type { BookStateJson } from './scan.js';
import type { CastLoader, ReuseHydratable } from '../tts/hydrate-reused-voice.js';
import { hydrateCastReusedVoices } from '../tts/hydrate-reused-voice-workspace.js';
import { markLinkedCloneSlots } from '../tts/mark-linked-clone-slots.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';

type Row = CastCharacter & Pick<ReuseHydratable, 'matchedFrom'>;

export interface LibraryVoiceUsage {
  bookId: string;
  bookTitle: string;
  characterId: string;
  characterName: string;
  /** She plays the voice only through this link (her `matchedFrom`): her own row
      holds nothing to clear. */
  viaLink?: { bookId: string; characterId: string };
}

interface CastJson {
  characters?: Row[];
}

/* Why a book could not be read, as the DELETE route answers it. The way out differs:
   a re-parse drops a damaged cast.json but leaves the waiting file, which only stops
   counting once the user let an analysis write a cast without the voices in it (#6868). */
const UNREADABLE_NOW = (t: string) =>
  `"${t}" could not be read just now, so this voice was not deleted. Try again in a moment.`;
const UNREADABLE = {
  busy: UNREADABLE_NOW,
  hidden: (t: string) =>
    `The saved voices of "${t}" could not be read, so this voice was not deleted. Try again in a moment. If you see this again, analyse that book, without the saved voices if it asks.`,
  cast: (t: string) =>
    `The cast of "${t}" is damaged, so this voice was not deleted. Re-parse that book, ${OR_DELETE_IF_IMPORTED}, then try again.`,
  missing: (t: string) =>
    `The cast of "${t}" is missing, so this voice was not deleted. Try again in a moment. If it stays missing, re-parse that book, ${OR_DELETE_IF_IMPORTED}.`,
  waiting: (t: string) =>
    `The saved voices of "${t}" are damaged, so this voice was not deleted. Analyse that book without the saved voices, ${OR_DELETE_IF_IMPORTED}, then try once more.`,
  state: (t: string) =>
    `The details of "${t}" are damaged, so this voice was not deleted. ${REPLACE_DAMAGED_BOOK}`,
  stateless: (t: string) =>
    `${UNREADABLE_NOW(t)} If the library keeps showing it as "Not set up", delete it there. To keep its text, add its manuscript as a new book first; finished audio is not kept.`,
};

/** A book that may use the voice could not be read. `sentence` names it and carries
    no path: safe to send. */
export class BookUnreadableError extends ScanBlindError {
  readonly sentence: string;

  constructor(why: keyof typeof UNREADABLE, bookDir: string, bookTitle: string, cause?: unknown) {
    super(`${why}: ${bookDir}`, { cause, bookTitle });
    this.sentence = UNREADABLE[why](bookTitle);
  }
}

const isBadJson = (e: unknown): boolean => (e as Error)?.name === 'SyntaxError';

/* A book's state.json. Its title is not known yet, so its folder names it. */
async function readState(bookDir: string): Promise<BookStateJson | null> {
  try {
    return await readStateJsonWithRecovery(stateJsonPath(bookDir));
  } catch (e) {
    throw new BookUnreadableError(isBadJson(e) ? 'state' : 'busy', bookDir, basename(bookDir), e);
  }
}

/* The analysis cache lies outside the book folder: confirming a book keeps it, a re-parse and
   a delete clear it. A manuscriptId that names no cache counts as one that is there. */
function hasAnalysisCache(manuscriptId: string): boolean {
  try {
    return existsSync(cachePath(manuscriptId));
  } catch {
    return true;
  }
}

/* One look: does the book show that it was analysed? Its analysis cache, had-cast.ts, and here
   also a list of lines, empty or not: a chapter change could save an empty one over an analysed
   book's lines (#6912), and a delete cannot be undone (#7027). */
const showsAnalysis = async (bookDir: string, manuscriptId: string): Promise<boolean> =>
  hasAnalysisCache(manuscriptId) || existsSync(manuscriptEditsJsonPath(bookDir)) || (await castLeftProof(bookDir));

/* A book's rows, from the file they are in now (`readHeldCast`). A file that cannot
   be read is never empty: it throws `BookUnreadableError`. So does a confirmed book
   with no cast.json that was analysed: one from an old backup never was (#7027). A
   waiting file beside no cast.json there is the book's cast when the book has no analysis
   cache, as a restored snapshot or a re-parse leaves it; beside a cache it is an old one
   and cast.json is hidden.
   `seen`: an earlier look found a cast or a sign of analysis ('found'), or could not read
   the book or refused it ('refused'), so finding nothing now is not "no users".
   A book noted as having voices waiting throws when neither file shows a row (#7007). */
async function readRows(bookDir: string, state: BookStateJson, recheck = true, seen?: 'found' | 'refused') {
  let held: Awaited<ReturnType<typeof readHeldCast<CastJson>>>;
  try {
    held = await readHeldCast<CastJson>(bookDir, recheck);
  } catch (e) {
    const why =
      e instanceof SavedVoicesDamagedError
        ? 'waiting'
        : e instanceof WaitingVoicesHiddenError
          ? 'hidden'
          : isBadJson(e)
            ? 'cast'
            : 'busy';
    throw new BookUnreadableError(why, bookDir, state.title, e);
  }
  /* The note as the walk read it: `readHeldCast` reads state.json again, and a read that
     fails there finds no note. */
  if (waitingVoicesHidden(state, held.cast, null)) throw new BookUnreadableError('hidden', bookDir, state.title);
  const refuse = (why: 'busy' | 'cast' | 'missing'): never => {
    assertBookDirStillThere(bookDir);
    throw new BookUnreadableError(why, bookDir, state.title);
  };
  if (!held.cast) {
    const look = () => showsAnalysis(bookDir, state.manuscriptId);
    const analysed = state.castConfirmed && (seen || (await (recheck ? onRecheck(look) : look())));
    /* "Nothing found" says nothing about a book that went out of reach meanwhile: its
       state.json is read again, after everything that was looked for. */
    if (!(await readState(bookDir))) refuse('busy');
    if (analysed || seen) refuse(state.castConfirmed ? 'missing' : 'busy');
  } else if (state.castConfirmed && held.waiting && held.absent) {
    const look = async () => hasAnalysisCache(state.manuscriptId);
    if (seen === 'refused' || (await (recheck ? onRecheck(look) : look()))) refuse('missing');
  }
  if (held.cast && !Array.isArray(held.cast.characters)) refuse('cast');
  return held;
}

/* One look at the rows of a folder with no state.json: undefined when none can be read. The
   walk takes two, around the one wait all books share. */
const lookAtRows = (bookDir: string): Promise<Row[] | undefined> =>
  readHeldCast<CastJson>(bookDir, false).then(
    ({ cast }) => (Array.isArray(cast?.characters) ? cast.characters : undefined),
    () => undefined,
  );

/* A listing that fails hides whether segments are there, so it counts; a file named `audio`
   holds none. */
function mayBeAnalysed(bookDir: string): boolean {
  try {
    return wasAnalysed(bookDir);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOTDIR';
  }
}

/* #7037 -- a listed folder with no state.json at either look. With no manuscript the library
   lists, it is no book, or what a delete left behind: it blocks nothing. Else its cast is read
   anyway and refuses when either look saw it use the voice. A cast that neither look can read
   refuses only a folder shown to have been analysed. The sentence follows what the library
   shows: with a state file or backup there that still gives nothing, "State unreadable"; with
   neither, "Not set up". A file that reads again is not called damaged. */
async function refuseIfStatelessUses(bookDir: string, voiceUuid: string, earlier?: Row[]): Promise<void> {
  if (!findManuscriptFile(bookDir)) return;
  const later = await lookAtRows(bookDir);
  const rows = earlier || later ? [...(earlier ?? []), ...(later ?? [])] : undefined;
  const blocks = rows
    ? rows.some((c) => withoutLibraryVoice(c, voiceUuid) !== null)
    : mayBeAnalysed(bookDir) || (await castLeftProof(bookDir));
  if (!blocks) return;
  const state = stateJsonPath(bookDir);
  let why: 'busy' | 'state' | 'stateless' = 'stateless';
  if (existsSync(state) || existsSync(`${state}.bak.1`)) why = (await readState(bookDir)) ? 'busy' : 'state';
  throw new BookUnreadableError(why, bookDir, basename(bookDir));
}

/* `run` over `items`, a few at a time, answers in order. */
async function fewAtATime<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += 8) out.push(...(await Promise.all(items.slice(i, i + 8).map(run))));
  return out;
}

/* Walk every book, confirmed or not, yielding (bookDir, state, cast) for the
   ones that have characters in cast.json or, waiting for analysis, in the reuse
   carryover. Shared by the scan below and
   `clearLibraryVoiceReferences` so both agree on which books are in scope.

   #5426 (owner decision 2026-12-08: fail closed on writes) -- both callers
   feed the DELETE route, so the walk lists with `listDirsStrict` and THROWS a
   `ScanBlindError` when a library folder cannot be listed, rather than
   treating it as empty. A lenient walk would report a voice unused because the
   one book using it sat in a folder the server could not see, and the route
   would erase the voice under that book's cast: a delete is never decided on a
   partial view. Only the library root not existing is an empty library. It also
   fails closed on a book move in flight or begun during the walk, and on a
   listed book folder gone by the time its state.json is read: the walk lists
   only the author and series levels, so a book moved mid-walk could drop out
   (see scan-blind.ts). A read-only scan refuses on ANY move that began during
   the walk. A caller that takes each book's book-op inside the walk passes its
   `track` instead (#5426): a rename queued behind one book's step is expected
   there, so the walk refuses only when a move hid a book with characters
   that it never handled (move-relist.ts). A walk whose step touched
   a duplicate-bookId twin refuses on any epoch rise (#5552).

   A file is missing, or unreadable, only at two looks (#6665). The books that need
   the second one get it together after the others, so they share one wait. A folder
   with no state.json at both is not yielded: it only refuses (`refuseIfStatelessUses`). */
async function* walkCasts(voiceUuid: string, track?: WalkTrack): AsyncGenerator<{
  bookDir: string;
  state: BookStateJson;
  cast: CastJson;
}> {
  const finishMoveGuard = beginMoveGuard();
  const startEpoch = bookMoveState().epoch;
  if (track) await markDuplicateBookIds(track);
  const again: Array<{ bookDir: string; state: BookStateJson | null; seen?: 'found' | 'refused'; rows?: Row[] }> = [];
  for (const authorName of listDirsStrict(BOOKS_ROOT)) {
    for (const seriesName of listDirsStrict(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirsStrict(join(BOOKS_ROOT, authorName, seriesName))) {
        const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        const state = await readState(bookDir);
        if (!state) assertBookDirStillThere(bookDir);
        let unread = false;
        const held =
          state &&
          (await readRows(bookDir, state, false).catch(() => {
            unread = true;
            return null;
          }));
        if (state && held?.cast?.characters?.length && !held.waiting) yield { bookDir, state, cast: held.cast };
        else {
          const seen = !state || unread ? 'refused' : held?.cast ? 'found' : undefined;
          again.push({ bookDir, state, seen, rows: state ? undefined : await lookAtRows(bookDir) });
        }
      }
    }
  }
  if (again.length > 0) await new Promise((r) => setTimeout(r, ABSENT_RECHECK_MS));
  const late = await fewAtATime(again, async (b) => {
    const state = b.state ?? (await readState(b.bookDir));
    if (!state) await refuseIfStatelessUses(b.bookDir, voiceUuid, b.rows);
    const cast = state && (await readRows(b.bookDir, state, false, b.seen)).cast;
    return state && cast?.characters?.length ? { bookDir: b.bookDir, state, cast } : null;
  });
  for (const book of late) if (book) yield book;
  if (track)
    await refuseIfMoveHidAnyBook(
      startEpoch,
      track,
      async (state, bookDir) => ((await readRows(bookDir, state)).cast?.characters?.length ?? 0) > 0,
      { includeUnconfirmed: true },
    );
  else finishMoveGuard();
}

/** The row without its use of the library voice, or null when it does not use
    it. The scan and the clearing both ask this, so the list the user confirms is
    what gets cleared. A row uses the voice when a slot names it by
    `libraryUuid`, or when the row's `voiceUuid` is the voice's and it has a Qwen
    slot with no `libraryUuid`, or a link that lends it one: the render then reads
    the voice's own file (`qwenStorageKey`). The `voiceUuid` goes with the Qwen
    slot, or the next design would write the deleted voice's file. */
function withoutLibraryVoice(row: Row, voiceUuid: string): Row | null {
  if (!row) return null; // a `null` row in a hand-edited or damaged cast
  let next = row;
  const slots = Object.entries(row.overrideTtsVoices ?? {});
  const kept = slots.filter(([, slot]) => slot?.libraryUuid !== voiceUuid);
  if (kept.length < slots.length) next = { ...row, overrideTtsVoices: Object.fromEntries(kept) };

  const onItsFile = row.voiceUuid === voiceUuid && !next.overrideTtsVoices?.qwen?.libraryUuid;
  if (onItsFile && (hasSlot(row) || row.matchedFrom?.bookId)) {
    next = withoutQwenSlot(next);
    delete next.voiceUuid;
  }
  return next === row ? null : next;
}

/** Every (book, character) pair that uses `voiceUuid`: by its own row
    (`withoutLibraryVoice`), or, marked `viaLink`, only by the voice its link lends
    it in a render (`hydrateCastReusedVoices`). Used by the DELETE route's pre-flight
    usage report — 409s with this list unless the caller confirms it. */
export async function scanLibraryVoiceUsage(voiceUuid: string): Promise<LibraryVoiceUsage[]> {
  const books: Array<{ state: BookStateJson; rows: Row[] }> = [];
  for await (const { state, cast } of walkCasts(voiceUuid))
    books.push({ state, rows: (cast.characters ?? []).filter(Boolean) });
  const uses = (row: Row): boolean => withoutLibraryVoice(row, voiceUuid) !== null;
  if (!books.some((b) => b.rows.some(uses))) return []; // nor does a link lead to it

  /* The render's own loader reads each source book again, and takes one it cannot
     read for "no voice". Here every book is in hand, the waiting ones too. */
  const loaded = new Map<string, Promise<Row[] | null>>();
  const copyOf = async (bookId: string): Promise<Row[] | null> => {
    const found = books.find((b) => b.state.bookId === bookId);
    if (!found) return null;
    const rows = structuredClone(found.rows);
    await markLinkedCloneSlots(rows);
    return rows;
  };
  const load: CastLoader = (bookId) => {
    if (!loaded.has(bookId)) loaded.set(bookId, copyOf(bookId));
    return loaded.get(bookId)!;
  };
  const listed = await fewAtATime(books, async ({ state, rows }) => {
    const played = rows.some((c) => c.matchedFrom?.bookId)
      ? await hydrateCastReusedVoices(await withoutDeadSlots(rows), load)
      : rows;
    return rows.flatMap((c, i): LibraryVoiceUsage[] => {
      const own = uses(c);
      if (!own && !uses(played[i]!)) return [];
      const { bookId = '', characterId = '' } = c.matchedFrom ?? {};
      return [
        {
          bookId: state.bookId,
          bookTitle: state.title,
          characterId: c.id,
          characterName: c.name ?? c.id,
          ...(own ? {} : { viaLink: { bookId, characterId } }),
        },
      ];
    });
  });
  return listed.flat();
}

/** Drops what `withoutLibraryVoice` names from every row that uses `voiceUuid`,
    leaving the character voiceless on that engine (fe-46's gate then
    surfaces "needs a voice"), unless she has a link: she then plays what the
    linked character has. Other engines' slots and every other
    character/book are left untouched. Writes the file the rows are in now,
    cast.json or a waiting book's carryover, and only when it changed. Called by the DELETE route after usage is confirmed
    (or when the voice turns out to be unused, where this is a no-op).

    #1981 — the whole per-book read-modify-write is wrapped in `withCastLock`,
    re-reading the rows fresh inside the lock rather than using
    the `cast` `walkCasts()` yielded: that snapshot is read OUTSIDE
    any lock (both here and in the read-only `scanLibraryVoiceUsage` above,
    which shares the same walker) and is stale by the time this function's
    write lands — a concurrent write to the SAME book (e.g. an overlapping
    `/assign`) between the walker's read and this write would otherwise be
    silently replayed over. A single per-book `withCastLock` per iteration
    suffices — never `withCastLocks` across every book at once — because the
    books are independent and this loop holds at most ONE cast lock at a
    time, releasing book A's before acquiring book B's; `withCastLocks`
    exists for the different case of needing several books' locks held
    atomically TOGETHER, which nothing here does. Rule 1 (one level of
    locking) still holds because nothing else in this call chain also takes
    a cast lock. */
export async function clearLibraryVoiceReferences(voiceUuid: string): Promise<void> {
  /* The per-book read-through-write, under that book's cast lock. Its caller holds
     the book's book-op (a book with an id) or nothing (one without). */
  const clearBook = (bookDir: string, state: BookStateJson, seen?: 'found'): Promise<void> =>
    withCastLock(bookDir, async () => {
      /* Which file is decided here, not by the walk: an analysis or a re-parse
         may have moved the rows since. */
      const { cast, waiting } = await readRows(bookDir, state, true, seen);
      if (!cast) return;

      let dirty = false;
      const characters = (cast.characters ?? []).map((c) => {
        const next = withoutLibraryVoice(c, voiceUuid);
        if (!next) return c;
        dirty = true;
        /* The own-voice mark goes with the last voice (plan 317). */
        return withoutSpentOwnMark(next);
      });

      if (!dirty) return;
      if (waiting) await writeJsonAtomic(castReuseCarryoverJsonPath(bookDir), { ...cast, characters });
      else await writeJsonAtomic(castJsonPath(bookDir), { ...cast, characters });
    });

  /* #3711 -- the caller (DELETE /:voiceUuid) holds the library-voice lock, so
     the lock order is library-voice -> book-op -> cast, taken PER BOOK, one
     book-op at a time (never nested). The book is resolved under its book-op
     so a book deleted since the walk saw it is skipped; a rename queued behind this
     write lands after it. Books already written are remembered by their
     RESOLVED folder AND bookId (a path can change hands, pass 3 of PR #5487): a
     book that moved, between the lock-free scan and its step, into a folder the
     walk has yet to reach resolves to the folder already written and is skipped
     there, while the
     twins of a duplicated bookId resolve to different folders and both get the
     write (PR #3714 review pass 1). A book that moves into a later folder AFTER
     its step is reached and cleared again -- harmless, the clear is idempotent. */
  const seen = new Map<string, string>();
  const track = newWalkTrack();
  for await (const { bookDir, state } of walkCasts(voiceUuid, track)) {
    if (!state.bookId) {
      /* No bookId: the resolver can never match this book, so no route can move
         it -- it still gets the write, under its cast lock alone. */
      await clearBook(bookDir, state, 'found');
      track.handled.set(resolve(bookDir), null);
      continue;
    }
    await withBookOp(
      state.bookId,
      async (b) => {
        if (track.duplicated.has(b.bookId)) track.touchedDuplicate = true;
        track.handled.set(resolve(b.bookDir), b.bookId);
        if (seen.get(b.bookDir) === b.bookId) return;
        seen.set(b.bookDir, b.bookId);
        /* The walk saw rows in `bookDir`; a book resolved elsewhere is looked at afresh. */
        await clearBook(b.bookDir, b.state, resolve(b.bookDir) === resolve(bookDir) ? 'found' : undefined);
        track.handledIds.add(b.bookId);
      },
      { hintDir: bookDir },
    );
  }
}
