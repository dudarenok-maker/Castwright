/* Plan 285 (#3400) — server-owned revisions operations (spec §2). One route per
   operation. Accept and reject run the audio step (today's code,
   workspace/chapter-take.ts) and then the JSON write, in that order; the JSON is
   written only if the audio step succeeded.

   Since plan 286 (PR 2) the client calls these and writes no revisions of its
   own: the server records pending entries itself (finalize) and refuses client
   revisions PUTs (book-state.ts). */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { audioDir } from '../workspace/paths.js';
import { BOOK_GONE, withBookOp } from '../workspace/book-op-lock.js';
import {
  acceptPreviousAudio,
  clearTakeIdMirror,
  findChapterAudio,
  findPreviousAudio,
  restorePreviousAudio,
} from '../workspace/chapter-take.js';
import { TakeEntryRefusal, reconcileSlugForEntry } from './take-entry-refusal.js';
import { requestFailureMessage, withKeyLock } from '../workspace/file-lock.js';
import {
  beginRevisionOp,
  commitRevisionOp,
  dismissDriftId,
  parseSelection,
  readRevisions,
  revisionOpLockKey,
  revisionsFailureText,
  toRevisionsState,
  type ChapterRef,
} from '../workspace/revisions-store.js';
import { isGenerationActive } from './generation.js';

export const revisionOpsRouter = Router();

const NOT_FOUND_MESSAGE = 'This take was replaced by a newer render or is no longer pending.';
const GONE_MESSAGE = 'This take was resolved or replaced while the operation ran.';

/* Per-chapter serialisation of accept/reject across steps 1-3 (#3400, review
   pass 1). The audio step runs OUTSIDE the revisions lock, so without this an
   accept's live-audio pre-check can pass while a reject is mid-restore, and the
   accept then deletes the .previous the reject is about to rename — both takes
   gone. Lock order: `revision-op` -> `revisions` (the store's leaf lock is taken
   inside this one for steps 1 and 3); never the other way round.

   The chapter is only known from the entry, so it is resolved with a lock-free
   read first. No pending entry => begin answers already-done/not-found and does
   no audio, so it runs unlocked; if an entry appears in between (begin answers
   `proceed` while unlocked) the flow re-runs under the chapter's key. */
type RetryUnder = { retryUnder: number };
async function serialisedPerChapter(
  bookDir: string,
  chapters: readonly ChapterRef[],
  revisionId: string,
  flow: (held: boolean) => Promise<Response | RetryUnder>,
): Promise<Response> {
  const lockedRun = (chapterId: number) =>
    withKeyLock(revisionOpLockKey(bookDir, chapterId), () => flow(true) as Promise<Response>);
  const pre = (await readRevisions(bookDir, chapters)).pending.find((p) => p.id === revisionId);
  if (pre) return lockedRun(pre.chapterId);
  const out = await flow(false);
  return 'retryUnder' in out ? lockedRun(out.retryUnder) : out;
}

revisionOpsRouter.post('/:bookId/revisions/:revisionId/accept', async (req: Request, res: Response) => {
  const { bookId, revisionId } = req.params;
  try {
    const parsed = parseSelection((req.body ?? {}).selection);
    if (!parsed.ok) return res.status(400).json({ error: 'invalid_selection', message: parsed.message });
    /* #3711 — book-op outermost (order: book-op -> revision-op -> revisions), held
       across all three steps so a folder rename queued behind this accept lands
       after the audio step and the revisions.json commit. */
    const outcome = await withBookOp(bookId, (handle) => {
    const { bookDir, state } = handle;
    const chapters: ChapterRef[] = state.chapters;

    return serialisedPerChapter(bookDir, chapters, revisionId, async (held) => {
      /* Step 1 — under the lock. */
      const begin = await beginRevisionOp(bookDir, chapters, 'accept', revisionId);
      if (begin.kind === 'proceed' && !held) return { retryUnder: begin.chapter.id };
      if (begin.kind === 'already-done') return res.json(toRevisionsState(bookId, begin.file));
      if (begin.kind === 'not-found') {
        return res
          .status(404)
          .json({ error: 'revision_not_found', message: NOT_FOUND_MESSAGE, state: toRevisionsState(bookId, begin.file) });
      }

      /* Step 2 — outside the lock. Refuse to delete the last copy: no live audio
         but a .previous still on disk (a failed restore or a failed finalize
         rename). The recovery is to retry Reject. Read-only pre-check; the audio
         code itself is unchanged. The body's state is a fresh lock-free read. */
      const root = audioDir(bookDir);
      /* §6.1 lazy migration, BEFORE the pre-check: a legacy chapter's wrong-named
         file, missing take id or stale state members are fixed first. A failure
         answers `TakeEntryRefusal`'s fixed text (no fs path). */
      await reconcileSlugForEntry(handle, begin.chapter.slug);
      if (!findChapterAudio(root, begin.chapter.slug) && findPreviousAudio(root, begin.chapter.slug)) {
        const current = await readRevisions(bookDir, chapters);
        return res.status(409).json({
          error: 'live_audio_missing',
          message:
            "This chapter's current audio is missing. Reject restores the earlier take; re-rendering the chapter replaces it.",
          state: toRevisionsState(bookId, current),
        });
      }
      await acceptPreviousAudio(root, begin.chapter.slug); // 'deleted' and 'none' both proceed

      /* Step 3 — under the lock. */
      const commit = await commitRevisionOp(bookDir, chapters, 'accept', revisionId, parsed.value);
      if (commit.kind === 'gone') {
        return res
          .status(409)
          .json({ error: 'revision_gone', message: GONE_MESSAGE, state: toRevisionsState(bookId, commit.file) });
      }
      return res.json(toRevisionsState(bookId, commit.file));
    });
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
    const outcome = await withBookOp(bookId, (handle) => {
    const { bookDir, state } = handle;
    const chapters: ChapterRef[] = state.chapters;

    return serialisedPerChapter(bookDir, chapters, revisionId, async (held) => {
      const begin = await beginRevisionOp(bookDir, chapters, 'reject', revisionId);
      if (begin.kind === 'proceed' && !held) return { retryUnder: begin.chapter.id };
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
      const root = audioDir(bookDir);
      /* §6.1 lazy migration BEFORE the restore: fixes a legacy chapter's files
         and mints the previous take its id into `.previous.segments.json`.
         No re-stamp (`restamp: false`): the live take is deleted below and
         Phase 3 stamps the restored one. A failure answers `TakeEntryRefusal`'s
         fixed text (never the fs error's own path-bearing message). */
      await reconcileSlugForEntry(handle, begin.chapter.slug, { restamp: false });
      let outcome: 'restored' | 'none';
      try {
        outcome = await restorePreviousAudio(root, begin.chapter.slug);
      } catch (err) {
        console.error('[revision-ops] reject: restore threw; revisions.json untouched', err);
        return res.status(500).json({ error: 'restore_failed', message: "Couldn't restore the original — try Reject again." });
      }
      if (outcome === 'none') {
        return res.status(409).json({
          error: 'no_previous_audio',
          message: 'Original audio not preserved.',
          state: toRevisionsState(bookId, begin.file),
        });
      }

      await clearTakeIdMirror(handle, begin.chapter.slug);

      const commit = await commitRevisionOp(bookDir, chapters, 'reject', revisionId);
      if (commit.kind === 'gone') {
        console.warn(
          `[revision-ops] reject ${revisionId}: the restored take stands with no timeline record (entry gone before step 3; #3456)`,
        );
        return res
          .status(409)
          .json({ error: 'revision_gone', message: GONE_MESSAGE, state: toRevisionsState(bookId, commit.file) });
      }
      return res.json(toRevisionsState(bookId, commit.file));
    });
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
