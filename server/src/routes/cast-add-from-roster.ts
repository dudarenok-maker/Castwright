/* POST /api/books/:bookId/cast/add-from-roster

   Add a NEW local character to the source book's cast, populated from a
   character that already exists in a prior series-mate book's cast.json.
   Complements POST /:bookId/cast/link-prior — link-prior aliases an
   EXISTING local character against a prior one. This route handles the
   case where the analyzer missed the character entirely in the current
   book (no local row to link), so the user picks the prior-book entry
   directly from the manuscript-view reassign picker.

   Side effects (durable):

   - Append a new character record to the SOURCE book's cast.json
     (atomic-rename). New id, name + gender + ageRange + role copied from
     target. voiceId preserved from target. voiceState = 'reused'.
     matchedFrom = { bookId: targetBookId, characterId: targetCharacterId,
     bookTitle, confidence: 1, byHand: true }.
   - No mutation on the TARGET book's cast.json. The user is picking an
     EXISTING prior-book entry by name as-is; we have no new alias info
     to teach the matcher. Different from link-prior where the local
     character's name surfaces as a new alias.

   Response shape: { character: <full new character record> }. The
   frontend dispatches castActions.addCharacter with the response so the
   redux store mirrors disk; immediately follows with
   manuscriptActions.setSentenceCharacter (or setSentencesCharacter) to
   reassign the sentence to the new local id.

   Idempotency: a repeat call with the same target produces a fresh new
   character row each time — the route does NOT dedupe against existing
   matchedFrom on the source side. The frontend is expected to gate the
   call on user intent (one click = one POST). */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { randomBytes } from 'node:crypto';
import { BOOK_GONE, peekBook, withBookOp } from '../workspace/book-op-lock.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { refuseUnreadRepairedBooks } from '../workspace/repaired-book-gate.js';
import type { CharacterOutput } from '../handoff/schemas.js';
import { castIdentityBusyRefusal } from './book-state.js';

export const castAddFromRosterRouter = Router();

type PersistedCharacter = CharacterOutput & {
  voiceId?: string;
  voiceState?: 'generated' | 'tuned' | 'reused' | 'locked';
  matchedFrom?: {
    bookId: string;
    characterId: string;
    bookTitle: string;
    confidence: number;
    byHand?: boolean;
  } | null;
  gender?: 'male' | 'female' | 'neutral';
  ageRange?: 'child' | 'teen' | 'adult' | 'elderly';
};
interface CastFile {
  characters: PersistedCharacter[];
}

interface AddFromRosterBody {
  targetBookId?: unknown;
  targetCharacterId?: unknown;
}

castAddFromRosterRouter.post(
  '/:bookId/cast/add-from-roster',
  async (req: Request, res: Response) => {
    const sourceBookId = req.params.bookId;
    const body = (req.body ?? {}) as AddFromRosterBody;
    const targetBookId = typeof body.targetBookId === 'string' ? body.targetBookId.trim() : '';
    const targetCharacterId =
      typeof body.targetCharacterId === 'string' ? body.targetCharacterId.trim() : '';

    if (!sourceBookId || !targetBookId || !targetCharacterId) {
      return res.status(400).json({
        error: 'bookId (path), targetBookId, and targetCharacterId are all required.',
      });
    }
    if (sourceBookId === targetBookId) {
      return res.status(400).json({
        error:
          'targetBookId must differ from the path bookId — adding from the same book is a no-op.',
      });
    }

    /* #3713 -- the path book is gated by the app-level repairedBookGate; the TARGET is named in the
       body, so the path gate cannot see it. Its cast (and the matchedFrom stamp the new row carries)
       is what this write copies from, so a stale client's target id must not be honoured unread. */
    if (await refuseUnreadRepairedBooks([targetBookId], req, res)) return;

    /* #3711 — book-op on the SOURCE (the only book written); the target is a
       read-only consultation through `peekBook`, which takes no lock and writes
       nothing. */
    const outcome = await withBookOp(sourceBookId, async (sourceLocated) => {
      /* R55 — a new row changes the id set: refused while an analysis runs, inside this book-op span. */
      const busy = castIdentityBusyRefusal(sourceBookId);
      if (busy) return res.status(409).json(busy);
      const targetLocated = await peekBook(targetBookId);
      if (!targetLocated)
        return res.status(404).json({ error: `Target book "${targetBookId}" not found.` });

      if (
        sourceLocated.state.author !== targetLocated.state.author ||
        sourceLocated.state.series !== targetLocated.state.series ||
        sourceLocated.state.isStandalone === true ||
        targetLocated.state.isStandalone === true
      ) {
        return res.status(404).json({
          error: 'Target book is not a series-mate of the source book.',
        });
      }

      /* #1981 — lock the SOURCE book only (it's the only one written); the
         target read below is a read-only consultation, not a second RMW, so
         `withCastLocks` (which would ALSO take a lock on the target book) would
         be widening the lock for no reason. The target read is a documented
         check-then-act residual (the target character could change between
         this read and use) — out of scope for this task, same as the other
         cross-book sites in this sweep. */
      return withCastLock(sourceLocated.bookDir, async () => {
      const sourceCast = await readJson<CastFile>(castJsonPath(sourceLocated.bookDir));
      const targetCast = await readJson<CastFile>(castJsonPath(targetLocated.bookDir));
      if (!sourceCast?.characters) {
        return res
          .status(409)
          .json({ error: 'Source book has no cast.json yet. Confirm cast before adding.' });
      }
      if (!targetCast?.characters?.length) {
        return res.status(409).json({ error: 'Target book has no cast on disk.' });
      }

      const target = targetCast.characters.find((c) => c.id === targetCharacterId);
      if (!target)
        return res.status(404).json({ error: `Target character "${targetCharacterId}" not found.` });

      /* Mint a unique id within the source book's cast. Prefer a readable
         slug derived from the target's id; fall back to a random suffix
         if it would collide. */
      const existingIds = new Set(sourceCast.characters.map((c) => c.id));
      const baseSlug = `${target.id}_from_${targetBookId.slice(0, 8)}`;
      let newId = baseSlug;
      if (existingIds.has(newId)) {
        newId = `${baseSlug}_${randomBytes(3).toString('hex')}`;
      }

      const newCharacter: PersistedCharacter = {
        id: newId,
        name: target.name,
        role: target.role ?? 'character',
        color: target.color ?? 'unset',
        gender: target.gender,
        ageRange: target.ageRange,
        voiceId: target.voiceId,
        voiceState: 'reused',
        matchedFrom: {
          bookId: targetBookId,
          characterId: targetCharacterId,
          bookTitle: targetLocated.state.title,
          confidence: 1,
          /* Plan 317 — the user picked her: the automatic match leaves this link alone. */
          byHand: true,
        },
      };

      const nextCharacters: PersistedCharacter[] = [...sourceCast.characters, newCharacter];
      await writeJsonAtomic(castJsonPath(sourceLocated.bookDir), {
        ...sourceCast,
        characters: nextCharacters,
      });

      console.log(
        `[cast-add-from-roster] ${sourceBookId} ← ${targetBookId}/${targetCharacterId} as "${newId}"`,
      );

      return res.json({ character: newCharacter });
      });
    });
    if (outcome === BOOK_GONE)
      return res.status(404).json({ error: `Source book "${sourceBookId}" not found.` });
    return outcome;
  },
);
