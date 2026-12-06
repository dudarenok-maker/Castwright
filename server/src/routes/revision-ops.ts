/* Plan 285 (#3400) — server-owned revisions operations (spec §2). One route per
   operation. Accept is `acceptTake` and Reject is `rejectTake`
   (workspace/chapter-take.ts), which own their audio step and their JSON write,
   in that order; the JSON is written only if the audio step succeeded.

   Since plan 286 (PR 2) the client calls these and writes no revisions of its
   own: the server records pending entries itself (finalize) and refuses client
   revisions PUTs (book-state.ts). */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { BOOK_GONE, bookJobKinds, withBookOp } from '../workspace/book-op-lock.js';
import { busySentence } from '../workspace/busy-sentence.js';
import { acceptTake, rejectTake } from '../workspace/chapter-take.js';
import { TakeEntryRefusal, reconcileBookForEntry, reconcileSlugForEntry } from './take-entry-refusal.js';
import {
  FS_FAILURE_REQUEST_ERROR,
  requestFailureMessage,
  requestFailureMessageFs,
} from '../workspace/file-lock.js';
import {
  beginRevisionOp,
  dismissDriftId,
  parseSelection,
  revisionsFailureText,
  toRevisionsState,
  type ChapterRef,
} from '../workspace/revisions-store.js';
import { isGenerationActive } from './generation.js';

export const revisionOpsRouter = Router();

const NOT_FOUND_MESSAGE = 'This take was replaced by a newer render or is no longer pending.';
const GONE_MESSAGE = 'This take was resolved or replaced while the operation ran.';

revisionOpsRouter.post('/:bookId/revisions/:revisionId/accept', async (req: Request, res: Response) => {
  const { bookId, revisionId } = req.params;
  try {
    const parsed = parseSelection((req.body ?? {}).selection);
    if (!parsed.ok) return res.status(400).json({ error: 'invalid_selection', message: parsed.message });
    /* #3711 — lock order: book-op -> revisions. book-op is held across both
       steps. It serialises accept and reject over their whole audio step, which
       runs OUTSIDE the revisions lock (so an accept cannot discard the previous
       take a reject is about to rename), and a folder rename queued behind this
       accept lands after the audio step and the revisions.json commit. */
    const outcome = await withBookOp(bookId, async (handle) => {
      const { bookDir, state } = handle;
      const chapters: ChapterRef[] = state.chapters;

      /* Step 1 — under the lock. */
      const begin = await beginRevisionOp(bookDir, chapters, 'accept', revisionId);
      if (begin.kind === 'already-done') return res.json(toRevisionsState(bookId, begin.file));
      if (begin.kind === 'not-found') {
        return res
          .status(404)
          .json({ error: 'revision_not_found', message: NOT_FOUND_MESSAGE, state: toRevisionsState(bookId, begin.file) });
      }

      /* Step 2 — outside the revisions lock. §6.1 first: a legacy chapter's
         wrong-named file, missing take id or stale state members are fixed, and
         a lone previous take is promoted. A failure answers `TakeEntryRefusal`'s
         fixed text (no fs path). */
      await reconcileBookForEntry(handle, begin.chapter.slug);
      await reconcileSlugForEntry(handle, begin.chapter.slug);
      let result: Awaited<ReturnType<typeof acceptTake>>;
      try {
        result = await acceptTake(handle, begin.chapter.slug, begin.entry, {
          revisionId,
          selection: parsed.value ?? {},
        });
      } catch (err) {
        console.warn(`[revision-ops] accept ${revisionId}: the take could not be accepted:`, err);
        /* A quick op's failed record step (E12, spec 1525-1526). */
        throw new TakeEntryRefusal(500, requestFailureMessageFs(err, FS_FAILURE_REQUEST_ERROR), err);
      }
      if (result.kind !== 'accepted') {
        return res
          .status(409)
          .json({ error: 'revision_gone', message: GONE_MESSAGE, state: toRevisionsState(bookId, result.file) });
      }
      return res.json(toRevisionsState(bookId, result.file));
    });
    if (outcome === BOOK_GONE) return res.status(404).json({ error: 'book_not_found', message: 'Book not found.' });
    return outcome;
  } catch (e) {
    console.error('[revision-ops] accept failed', e);
    if (e instanceof TakeEntryRefusal) {
      return e.status === 409
        ? res.status(409).json({ error: 'take_repair_pending', code: 'take_repair_pending', message: e.sentence })
        : res.status(500).json({ error: e.sentence });
    }
    /* Plan 285 — the store takes the per-book revisions lock, whose key embeds
       the absolute book path. Same curation as every whole-request site. */
    return res.status(500).json({ error: requestFailureMessage(e, revisionsFailureText(e, 'Failed to accept revision.')) });
  }
});

revisionOpsRouter.post('/:bookId/revisions/:revisionId/reject', async (req: Request, res: Response) => {
  const { bookId, revisionId } = req.params;
  try {
    /* #3711 — book-op outermost; see accept above. */
    const outcome = await withBookOp(bookId, async (handle) => {
      const { bookDir, state } = handle;
      const chapters: ChapterRef[] = state.chapters;

      const begin = await beginRevisionOp(bookDir, chapters, 'reject', revisionId);
      if (begin.kind === 'already-done') return res.json(toRevisionsState(bookId, begin.file));
      if (begin.kind === 'not-found') {
        return res
          .status(404)
          .json({ error: 'revision_not_found', message: NOT_FOUND_MESSAGE, state: toRevisionsState(bookId, begin.file) });
      }

      /* Step 2 — the same busy check today's restore route makes. */
      if (isGenerationActive(bookId)) {
        return res.status(409).json({
          error: 'chapter_busy',
          message: 'This chapter is busy — try again when it finishes.',
          state: toRevisionsState(bookId, begin.file),
        });
      }
      /* OD7 (#4324) — an export reads the live audio this restore replaces.
         Export jobs register under book-op, held here, so none can slip in. */
      if (bookJobKinds(bookId).includes('export')) {
        return res.status(409).json({
          error: 'book_busy',
          code: 'book_busy',
          message: busySentence(['export'], 'restore-take'),
          state: toRevisionsState(bookId, begin.file),
        });
      }
      /* §6.1 lazy migration BEFORE the restore: fixes a legacy chapter's files
         and mints the previous take its id into `.previous.segments.json`.
         No re-stamp (`restamp: false`): the restore stamps the take it brings
         back. A failure answers `TakeEntryRefusal`'s fixed text (never the fs
         error's own path-bearing message). */
      await reconcileBookForEntry(handle, begin.chapter.slug);
      const { restored } = await reconcileSlugForEntry(handle, begin.chapter.slug, { restamp: false });
      let result: Awaited<ReturnType<typeof rejectTake>>;
      try {
        result = await rejectTake(handle, begin.chapter.slug, begin.entry, { restored });
      } catch (err) {
        console.warn(`[revision-ops] reject ${revisionId}: the take could not be rejected:`, err);
        /* A quick op's failed record step: a parked stamp or the JSON write. */
        throw new TakeEntryRefusal(500, requestFailureMessageFs(err, FS_FAILURE_REQUEST_ERROR), err);
      }
      if (result.kind === 'restore-failed') {
        console.error('[revision-ops] reject: restore threw; revisions.json untouched', result.error);
        return res.status(500).json({ error: 'restore_failed', message: "Couldn't restore the original — try Reject again." });
      }
      if (result.kind === 'none') {
        return res.status(409).json({
          error: 'no_previous_audio',
          message: 'Original audio not preserved.',
          state: toRevisionsState(bookId, result.file),
        });
      }
      if (result.kind === 'gone') {
        return res
          .status(409)
          .json({ error: 'revision_gone', message: GONE_MESSAGE, state: toRevisionsState(bookId, result.file) });
      }
      return res.json(toRevisionsState(bookId, result.file));
    });
    if (outcome === BOOK_GONE) return res.status(404).json({ error: 'book_not_found', message: 'Book not found.' });
    return outcome;
  } catch (e) {
    console.error('[revision-ops] reject failed', e);
    if (e instanceof TakeEntryRefusal) {
      return e.status === 409
        ? res.status(409).json({ error: 'take_repair_pending', code: 'take_repair_pending', message: e.sentence })
        : res.status(500).json({ error: e.sentence });
    }
    return res.status(500).json({ error: requestFailureMessage(e, revisionsFailureText(e, 'Failed to reject revision.')) });
  }
});

revisionOpsRouter.post('/:bookId/drift/:driftId/dismiss', async (req: Request, res: Response) => {
  const { bookId, driftId } = req.params;
  try {
    /* #3711 — book-op outermost; see accept above. */
    const file = await withBookOp(bookId, (located) =>
      dismissDriftId(located.bookDir, located.state.chapters, driftId),
    );
    if (file === BOOK_GONE) return res.status(404).json({ error: 'book_not_found', message: 'Book not found.' });
    return res.json(toRevisionsState(bookId, file));
  } catch (e) {
    console.error('[revision-ops] dismiss failed', e);
    return res.status(500).json({ error: requestFailureMessage(e, revisionsFailureText(e, 'Failed to dismiss drift.')) });
  }
});
