/* POST /api/books/:bookId/cast/:characterId/not-linked-to  (plan 101)

   "These two cross-book characters look like duplicates to the voices-view
   detector, but they ARE intentionally separate people (e.g. teenage
   Wren vs adult Wren)." Writes a symmetric pair record to BOTH books'
   cast.json so the duplicate-candidate predicate stops surfacing this
   pair on either side.

   Same series-scope guard as cast-link-prior.ts: same author + series,
   neither side standalone. Cross-series rejection is intentional — a
   global "ignore this pair forever" list is out of scope.

   Idempotent: a pair already present on a side with `origin: 'user'` is a
   no-op on that side; an inherited or origin-less entry for the pair is
   rewritten to `'user'` (#4988). The other side still gets the write so
   both ends settle into agreement on retry. Self-pair (same book + same
   character id) is rejected with 400. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { BOOK_GONE, peekBook, withBookOps } from '../workspace/book-op-lock.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { withCastLocks } from '../workspace/cast-lock.js';
import type { CharacterOutput } from '../handoff/schemas.js';
import { refuseUnreadRepairedBooks } from '../workspace/repaired-book-gate.js';

export const castNotLinkedToRouter = Router();

type PersistedCharacter = CharacterOutput & { voiceId?: string };
interface CastFile {
  characters: PersistedCharacter[];
}

interface NotLinkedToBody {
  otherBookId?: unknown;
  otherCharacterId?: unknown;
}

castNotLinkedToRouter.post(
  '/:bookId/cast/:characterId/not-linked-to',
  async (req: Request, res: Response) => {
    const sourceBookId = req.params.bookId;
    const sourceCharacterId = req.params.characterId;
    const body = (req.body ?? {}) as NotLinkedToBody;
    const otherBookId = typeof body.otherBookId === 'string' ? body.otherBookId.trim() : '';
    const otherCharacterId =
      typeof body.otherCharacterId === 'string' ? body.otherCharacterId.trim() : '';

    if (!sourceBookId || !sourceCharacterId || !otherBookId || !otherCharacterId) {
      return res.status(400).json({
        error: 'bookId (path), characterId (path), otherBookId, and otherCharacterId are required.',
      });
    }
    if (sourceBookId === otherBookId && sourceCharacterId === otherCharacterId) {
      return res.status(400).json({
        error: 'otherBookId + otherCharacterId must differ from the source (self-pair).',
      });
    }
    if (sourceBookId === otherBookId) {
      return res.status(400).json({
        error:
          'not-linked-to is for CROSS-book pairs; use cast/merge for same-book duplicates.',
      });
    }
    /* #3713 (PR #4004 pass 4): the pair is written to the OTHER book's cast.json too, and a stale
       tab's character id there may name a different row than the user saw. The path book is gated
       by the mount. */
    if (await refuseUnreadRepairedBooks([otherBookId], req, res)) return;

    /* #3711 -- both books' book-op (sorted), then both cast locks; the handles are
       resolved UNDER the locks so a rename of either book lands after this. */
    const outcome = await withBookOps([sourceBookId, otherBookId], async (books) => {
    const sourceLocated = books.find((b) => b.bookId === sourceBookId)!;
    const otherLocated = books.find((b) => b.bookId === otherBookId)!;

    if (
      sourceLocated.state.author !== otherLocated.state.author ||
      sourceLocated.state.series !== otherLocated.state.series ||
      sourceLocated.state.isStandalone === true ||
      otherLocated.state.isStandalone === true
    ) {
      return res.status(404).json({
        error: 'Other book is not a series-mate of the source book.',
      });
    }

    /* #1981 (Task 8) — this route touches TWO books' cast.json (the
       symmetric notLinkedTo pair-write on each side). withCastLocks holds
       both for the whole read-through-write span, sorted so a concurrent
       call with the books in the opposite role can't AB/BA against it. The
       read and the decisions derived from it (sourceChanged, otherChanged)
       live inside the lock, per rule 2. */
    return withCastLocks([sourceLocated.bookDir, otherLocated.bookDir], async () => {
      const sourceCast = await readJson<CastFile>(castJsonPath(sourceLocated.bookDir));
      const otherCast = await readJson<CastFile>(castJsonPath(otherLocated.bookDir));
      if (!sourceCast?.characters?.length)
        return res.status(409).json({ error: 'Source book has no cast on disk yet.' });
      if (!otherCast?.characters?.length)
        return res.status(409).json({ error: 'Other book has no cast on disk yet.' });

      const sourceCharacter = sourceCast.characters.find((c) => c.id === sourceCharacterId);
      if (!sourceCharacter)
        return res
          .status(404)
          .json({ error: `Source character "${sourceCharacterId}" not found.` });
      const otherCharacter = otherCast.characters.find((c) => c.id === otherCharacterId);
      if (!otherCharacter)
        return res.status(404).json({ error: `Other character "${otherCharacterId}" not found.` });

      /* Pair-write: add (otherBookId, otherCharacterId) to source.notLinkedTo,
         and (sourceBookId, sourceCharacterId) to other.notLinkedTo. Each side
         deduped — if an `origin: 'user'` entry already exists on a given side,
         that side is a no-op; an inherited or origin-less entry for the pair is
         marked `'user'` (#4988). Symmetric write avoids stale half-state on
         retry. */
      const sourceChanged = appendNotLinked(sourceCharacter, otherBookId, otherCharacterId);
      const otherChanged = appendNotLinked(otherCharacter, sourceBookId, sourceCharacterId);

      if (sourceChanged) {
        await writeJsonAtomic(castJsonPath(sourceLocated.bookDir), {
          characters: sourceCast.characters,
        });
      }
      if (otherChanged) {
        await writeJsonAtomic(castJsonPath(otherLocated.bookDir), {
          characters: otherCast.characters,
        });
      }

      console.log(
        `[cast-not-linked-to] ${sourceBookId}/${sourceCharacterId} ↮ ${otherBookId}/${otherCharacterId}` +
          (sourceChanged || otherChanged ? '' : ' (no-op: already recorded on both sides)'),
      );

      return res.json({
        pair: {
          a: { bookId: sourceBookId, characterId: sourceCharacterId },
          b: { bookId: otherBookId, characterId: otherCharacterId },
        },
      });
    });
    });
    if (outcome === BOOK_GONE) {
      /* Which side vanished only matters for the sentence; peekBook is read-only. */
      const source = await peekBook(sourceBookId);
      return res.status(404).json({
        error: source ? `Other book "${otherBookId}" not found.` : `Source book "${sourceBookId}" not found.`,
      });
    }
    return outcome;
  },
);

/* DELETE /api/books/:bookId/cast/:characterId/not-linked-to  (fs-11)

   Undo a prior "different on purpose" decision — removes the symmetric
   `notLinkedTo` pair from BOTH books' cast.json so the voices-view duplicate
   detector starts surfacing the pair again. Same guards + body shape as the
   POST (cross-book only, series-mate scope, self-pair rejected). Fully
   idempotent: an absent pair on either side is a no-op for that side; the
   route still 200s so an over-eager double-unmark doesn't error. */
castNotLinkedToRouter.delete(
  '/:bookId/cast/:characterId/not-linked-to',
  async (req: Request, res: Response) => {
    const sourceBookId = req.params.bookId;
    const sourceCharacterId = req.params.characterId;
    const body = (req.body ?? {}) as NotLinkedToBody;
    const otherBookId = typeof body.otherBookId === 'string' ? body.otherBookId.trim() : '';
    const otherCharacterId =
      typeof body.otherCharacterId === 'string' ? body.otherCharacterId.trim() : '';

    if (!sourceBookId || !sourceCharacterId || !otherBookId || !otherCharacterId) {
      return res.status(400).json({
        error: 'bookId (path), characterId (path), otherBookId, and otherCharacterId are required.',
      });
    }
    if (sourceBookId === otherBookId && sourceCharacterId === otherCharacterId) {
      return res.status(400).json({
        error: 'otherBookId + otherCharacterId must differ from the source (self-pair).',
      });
    }
    if (sourceBookId === otherBookId) {
      return res.status(400).json({
        error: 'not-linked-to is for CROSS-book pairs; nothing same-book to unmark.',
      });
    }
    /* #3713 (PR #4004 pass 4): same as the POST -- the other book's edge is removed too. */
    if (await refuseUnreadRepairedBooks([otherBookId], req, res)) return;

    /* #3711 -- both books' book-op (sorted), then both cast locks; the handles are
       resolved UNDER the locks so a rename of either book lands after this. */
    const outcome = await withBookOps([sourceBookId, otherBookId], async (books) => {
    const sourceLocated = books.find((b) => b.bookId === sourceBookId)!;
    const otherLocated = books.find((b) => b.bookId === otherBookId)!;

    if (
      sourceLocated.state.author !== otherLocated.state.author ||
      sourceLocated.state.series !== otherLocated.state.series ||
      sourceLocated.state.isStandalone === true ||
      otherLocated.state.isStandalone === true
    ) {
      return res.status(404).json({
        error: 'Other book is not a series-mate of the source book.',
      });
    }

    /* #1981 (Task 8) — same two-book span as the POST above; see its
       comment. */
    return withCastLocks([sourceLocated.bookDir, otherLocated.bookDir], async () => {
      const sourceCast = await readJson<CastFile>(castJsonPath(sourceLocated.bookDir));
      const otherCast = await readJson<CastFile>(castJsonPath(otherLocated.bookDir));
      if (!sourceCast?.characters?.length)
        return res.status(409).json({ error: 'Source book has no cast on disk yet.' });
      if (!otherCast?.characters?.length)
        return res.status(409).json({ error: 'Other book has no cast on disk yet.' });

      const sourceCharacter = sourceCast.characters.find((c) => c.id === sourceCharacterId);
      if (!sourceCharacter)
        return res
          .status(404)
          .json({ error: `Source character "${sourceCharacterId}" not found.` });
      const otherCharacter = otherCast.characters.find((c) => c.id === otherCharacterId);
      if (!otherCharacter)
        return res.status(404).json({ error: `Other character "${otherCharacterId}" not found.` });

      /* Pair-remove: drop (otherBookId, otherCharacterId) from source.notLinkedTo
         and (sourceBookId, sourceCharacterId) from other.notLinkedTo. Each side
         a no-op when the entry is already absent — symmetric so retry settles
         both ends. */
      const sourceChanged = removeNotLinked(sourceCharacter, otherBookId, otherCharacterId);
      const otherChanged = removeNotLinked(otherCharacter, sourceBookId, sourceCharacterId);

      if (sourceChanged) {
        await writeJsonAtomic(castJsonPath(sourceLocated.bookDir), {
          characters: sourceCast.characters,
        });
      }
      if (otherChanged) {
        await writeJsonAtomic(castJsonPath(otherLocated.bookDir), {
          characters: otherCast.characters,
        });
      }

      console.log(
        `[cast-not-linked-to] (delete) ${sourceBookId}/${sourceCharacterId} ↮ ${otherBookId}/${otherCharacterId}` +
          (sourceChanged || otherChanged ? '' : ' (no-op: pair absent on both sides)'),
      );

      return res.json({
        pair: {
          a: { bookId: sourceBookId, characterId: sourceCharacterId },
          b: { bookId: otherBookId, characterId: otherCharacterId },
        },
      });
    });
    });
    if (outcome === BOOK_GONE) {
      /* Which side vanished only matters for the sentence; peekBook is read-only. */
      const source = await peekBook(sourceBookId);
      return res.status(404).json({
        error: source ? `Other book "${otherBookId}" not found.` : `Source book "${sourceBookId}" not found.`,
      });
    }
    return outcome;
  },
);

/* Append the (bookId, characterId) entry to `character.notLinkedTo` in place,
   recorded as `origin: 'user'` (#4988). An existing entry for the pair that is
   inherited or has no origin is set to `'user'`. Returns true when the write
   changed the array, false when the entry was already `'user'` (keeps the disk
   write fully idempotent). */
function appendNotLinked(
  character: PersistedCharacter,
  bookId: string,
  characterId: string,
): boolean {
  const existing = character.notLinkedTo ?? [];
  const present = existing.find((p) => p.bookId === bookId && p.characterId === characterId);
  if (present) {
    if (present.origin === 'user') return false;
    present.origin = 'user';
    return true;
  }
  character.notLinkedTo = [...existing, { bookId, characterId, origin: 'user' }];
  return true;
}

/* Remove the (bookId, characterId) entry from `character.notLinkedTo` in
   place. Returns true when the write changed the array, false when the entry
   was already absent (keeps the disk write fully idempotent). */
function removeNotLinked(
  character: PersistedCharacter,
  bookId: string,
  characterId: string,
): boolean {
  const existing = character.notLinkedTo ?? [];
  const next = existing.filter((p) => !(p.bookId === bookId && p.characterId === characterId));
  if (next.length === existing.length) return false;
  character.notLinkedTo = next;
  return true;
}
