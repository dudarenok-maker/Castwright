/* fs-38 Wave 1, Task 5 — voice-library usage scan + reference clearing.

   DELETE /api/voice-library/:voiceUuid needs to know, before erasing
   anything, which cast characters (across every book in the workspace)
   currently reference the voice — so the route can report it and require
   an explicit confirm. Reuses the SAME books/ directory-walk shape as
   `routes/voices.ts`'s `aggregateVoices` (author/series/title, gated on
   `state.castConfirmed`), but reads far less: no voice aggregation, no
   sample-cache lookups, just a scan for the matching `libraryUuid`. */

import { join, resolve } from 'node:path';
import { BOOKS_ROOT, castJsonPath, stateJsonPath } from './paths.js';
import { readJson, writeJsonAtomic } from './state-io.js';
import { withCastLock } from './cast-lock.js';
import { bookMoveState, withBookOp } from './book-op-lock.js';
import { readStateJsonWithRecovery } from './state-migrate.js';
import { assertBookDirStillThere, beginMoveGuard, listDirsStrict } from './scan-blind.js';
import { markDuplicateBookIds, newWalkTrack, refuseIfMoveHidAnyBook, type WalkTrack } from './move-relist.js';
import type { BookStateJson } from './scan.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';

export interface LibraryVoiceUsage {
  bookId: string;
  bookTitle: string;
  characterId: string;
  characterName: string;
}

interface CastJson {
  characters?: CastCharacter[];
}

/* Walk every confirmed book's cast.json, yielding (bookDir, state, cast)
   for the ones that actually have characters. Shared by the scan below and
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
   there, so the walk refuses only when a move hid a confirmed book with
   characters that it never handled (move-relist.ts). A walk whose step touched
   a duplicate-bookId twin refuses on any epoch rise (#5552). */
async function* walkConfirmedCasts(track?: WalkTrack): AsyncGenerator<{
  bookDir: string;
  state: BookStateJson;
  cast: CastJson;
}> {
  const finishMoveGuard = beginMoveGuard();
  const startEpoch = bookMoveState().epoch;
  if (track) await markDuplicateBookIds(track);
  for (const authorName of listDirsStrict(BOOKS_ROOT)) {
    for (const seriesName of listDirsStrict(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirsStrict(join(BOOKS_ROOT, authorName, seriesName))) {
        const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        const state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
        if (!state) assertBookDirStillThere(bookDir);
        if (!state || !state.castConfirmed) continue;
        const cast = await readJson<CastJson>(castJsonPath(bookDir));
        if (!cast?.characters?.length) continue;
        yield { bookDir, state, cast };
      }
    }
  }
  if (track)
    await refuseIfMoveHidAnyBook(
      startEpoch,
      track,
      async (_state, bookDir) => ((await readJson<CastJson>(castJsonPath(bookDir)))?.characters?.length ?? 0) > 0,
    );
  else finishMoveGuard();
}

function referencesVoice(character: CastCharacter, voiceUuid: string): boolean {
  const overrides = character.overrideTtsVoices;
  if (!overrides) return false;
  return Object.values(overrides).some((slot) => slot?.libraryUuid === voiceUuid);
}

/** Every (book, character) pair whose `overrideTtsVoices[*].libraryUuid`
    references `voiceUuid`. Used by the DELETE route's pre-flight usage
    report — 409s with this list unless the caller passes `?confirm=1`. */
export async function scanLibraryVoiceUsage(voiceUuid: string): Promise<LibraryVoiceUsage[]> {
  const out: LibraryVoiceUsage[] = [];
  for await (const { state, cast } of walkConfirmedCasts()) {
    for (const c of cast.characters ?? []) {
      if (!referencesVoice(c, voiceUuid)) continue;
      out.push({
        bookId: state.bookId,
        bookTitle: state.title,
        characterId: c.id,
        characterName: c.name ?? c.id,
      });
    }
  }
  return out;
}

/** Drops every `overrideTtsVoices[engine]` slot that references `voiceUuid`,
    leaving the character voiceless on that engine (fe-46's gate then
    surfaces "needs a voice"). Sibling engine slots and every other
    character/book are left untouched. Only writes a cast.json that
    actually changed. Called by the DELETE route after usage is confirmed
    (or when the voice turns out to be unused, where this is a no-op).

    #1981 — the whole per-book read-modify-write is wrapped in `withCastLock`,
    re-reading `castJsonPath(bookDir)` fresh inside the lock rather than using
    the `cast` `walkConfirmedCasts()` yielded: that snapshot is read OUTSIDE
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
  const clearBook = (bookDir: string): Promise<void> =>
    withCastLock(bookDir, async () => {
      const cast = await readJson<CastJson>(castJsonPath(bookDir));
      if (!cast) return;

      let dirty = false;
      const characters = (cast.characters ?? []).map((c) => {
        const overrides = c.overrideTtsVoices;
        if (!overrides) return c;
        const next = { ...overrides };
        let changed = false;
        for (const engine of Object.keys(overrides) as (keyof typeof overrides)[]) {
          if (overrides[engine]?.libraryUuid === voiceUuid) {
            delete next[engine];
            changed = true;
          }
        }
        if (!changed) return c;
        dirty = true;
        return { ...c, overrideTtsVoices: next };
      });

      if (dirty) {
        await writeJsonAtomic(castJsonPath(bookDir), { ...cast, characters });
      }
    });

  /* #3711 -- the caller (DELETE /:voiceUuid) holds the library-voice lock, so
     the lock order is library-voice -> book-op -> cast, taken PER BOOK, one
     book-op at a time (never nested). The book is resolved under its book-op
     and the scope (still a confirmed cast) re-checked on the fresh state, so a
     book deleted since the walk saw it is skipped; a rename queued behind this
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
  for await (const { bookDir, state } of walkConfirmedCasts(track)) {
    if (!state.bookId) {
      /* No bookId: the resolver can never match this book, so no route can move
         it -- it still gets the write, under its cast lock alone. */
      await clearBook(bookDir);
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
        if (!b.state.castConfirmed) return;
        await clearBook(b.bookDir);
        track.handledIds.add(b.bookId);
      },
      { hintDir: bookDir },
    );
  }
}
