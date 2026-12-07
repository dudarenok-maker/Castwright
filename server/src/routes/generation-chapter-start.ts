/* A render's chapter-start span (#4320; spec
   2026-11-13-chapter-take-lifecycle-design.md §4.1 "Where a full render reads
   startTakeId"; R3-1, R5-4, R8-2, E10, E12, E14).

   Before any synthesis, one short book-op span replays the chapter's journals,
   re-reads `excluded` (E17, R11-4), mints the live take's id and reads it. The
   render hands that id to its commit, which keeps the take it names as the
   previous one when another render of the chapter committed meanwhile. */

import {
  BOOK_GONE,
  readBookStateOrThrow,
  withBookOpRetry,
  type BookHandle,
} from '../workspace/book-op-lock.js';
import {
  TAKE_JOURNAL_CONFLICT_ERROR,
  TAKE_REPAIR_PENDING_ERROR,
  chapterAudioExists,
  classifyReplayFailure,
  ensureTakeIdentity,
  isSupersedable,
  isTakeId,
  listTakeJournals,
  livePartPath,
  readTakeJournal,
  reconcileBook,
  reconcileSlug,
  runWithRecordStepBudget,
  type TakeId,
} from '../workspace/chapter-take.js';
import { FS_FAILURE_REQUEST_ERROR, requestFailureMessageFs } from '../workspace/file-lock.js';
import { audioDir } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';

export type ChapterStart =
  /* `startTakeId`: the live take's id, or `null` when there is no live take or
     its id could not be minted or read. */
  | { ready: true; startTakeId: TakeId | null }
  /* The chapter fails before synthesis, with this curated, path-free sentence. */
  | { ready: false; errorReason: string; code?: 'take_repair_pending' }
  /* The replay left the chapter excluded: not rendered, and not a failure. */
  | { ready: false; skipped: true };

/* True when the next commit supersedes every journal naming `slug`, so nothing
   they still owe can cost the render. A journal that cannot be read throws. */
async function nothingBlocksCommit(book: BookHandle, slug: string): Promise<boolean> {
  const refs = (await listTakeJournals(book)).journals.get(slug) ?? [];
  for (const { path } of refs) {
    const read = await readTakeJournal(path);
    if (read.kind !== 'ok' || !isSupersedable(read.journal)) return false;
  }
  return true;
}

/* Replay the book's journals that name this chapter, then the chapter's own. The
   span lists `audio/` once and shares it. Throws what blocks the chapter. */
async function replayChapterJournals(book: BookHandle, slug: string): Promise<void> {
  const listing = await listTakeJournals(book);
  await reconcileBook(book, listing, { touches: [slug] });
  try {
    await reconcileSlug(book, slug, { listing });
  } catch (err) {
    if (classifyReplayFailure(err) !== 'record' || !(await nothingBlocksCommit(book, slug))) {
      throw err;
    }
    console.warn(
      `[generation] ${slug}: a repair is unfinished; the render goes on and the commit will supersede it:`,
      err,
    );
  }
}

/* Read after the replay: a drop journal it rolled forward has set `excluded`
   since the caller chose its chapters. */
async function isExcluded(book: BookHandle, slug: string): Promise<boolean> {
  const state = await readBookStateOrThrow(book.bookDir);
  return state?.chapters.find((c) => c.slug === slug)?.excluded === true;
}

/* E17: a replay that rolled a drop forward excluded the chapter before it parked
   on the entry drop, so the failure answers a chapter that is skipped, not failed.
   A state that cannot be read leaves the failure as it was. */
async function skippedIfExcluded(
  bookDir: string,
  slug: string,
): Promise<{ ready: false; skipped: true } | null> {
  try {
    const state = await readBookStateOrThrow(bookDir);
    return state?.chapters.find((c) => c.slug === slug)?.excluded === true
      ? { ready: false, skipped: true }
      : null;
  } catch {
    return null;
  }
}

/* The live take's id, minted first when it has none. A failure never stops a
   full render (R8-2): it commits without the id. */
async function readStartTakeId(book: BookHandle, slug: string): Promise<TakeId | null> {
  try {
    await ensureTakeIdentity(book, slug);
    const root = audioDir(book.bookDir);
    if (!chapterAudioExists(root, slug)) return null;
    const segments = await readJson<{ takeId?: unknown }>(livePartPath(root, slug, 'segments'));
    const takeId = segments?.takeId;
    return isTakeId(takeId) ? takeId : null;
  } catch (err) {
    console.warn(`[generation] ${slug}: no take id at chapter start; rendering without it:`, err);
    return null;
  }
}

/** Open the chapter-start span. A journal stuck on a move step blocks the
    chapter at once; any other record step that blocks it gets the record-step
    budget, three attempts in fresh spans. `sleep` waits between attempts.
    Throws `signal`'s AbortError when it aborts; every other failure is answered. */
export async function openChapterStartSpan(input: {
  bookId: string;
  bookDir: string;
  slug: string;
  signal: AbortSignal;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<ChapterStart> {
  const { bookId, bookDir, slug, signal } = input;
  /* Lock order in the chapter-start span: `book-op` → `book` → `state-json`, and `book-op` → `revisions`; never nested. */
  try {
    const result = await runWithRecordStepBudget(
      (run: (book: BookHandle) => Promise<void>) =>
        /* A pre-entry acquisition timeout is retried, as the registration's is
           (`runBookJob`): `openSpan` throws it past the record-step budget. */
        withBookOpRetry(bookId, run, { backfill: false, hintDir: bookDir }),
      async (book): Promise<{ skipped: true } | { startTakeId: TakeId | null }> => {
        await replayChapterJournals(book, slug);
        if (await isExcluded(book, slug)) return { skipped: true };
        return { startTakeId: await readStartTakeId(book, slug) };
      },
      {
        sleep: async (ms) => {
          await input.sleep(ms, signal);
          signal.throwIfAborted();
        },
      },
    );
    signal.throwIfAborted();
    if (result === BOOK_GONE) return { ready: false, errorReason: 'Book not found.' };
    if ('startTakeId' in result) return { ready: true, startTakeId: result.startTakeId };
    if ('skipped' in result) return { ready: false, skipped: true };
    return (await skippedIfExcluded(bookDir, slug)) ?? { ready: false, errorReason: result.message };
  } catch (err) {
    if ((err as { name?: string } | null)?.name === 'AbortError') throw err;
    console.warn(`[generation] ${slug}: the chapter cannot start:`, err);
    const skipped = await skippedIfExcluded(bookDir, slug);
    if (skipped) return skipped;
    switch (classifyReplayFailure(err)) {
      case 'move':
        return { ready: false, errorReason: TAKE_REPAIR_PENDING_ERROR, code: 'take_repair_pending' };
      case 'conflict':
        return { ready: false, errorReason: TAKE_JOURNAL_CONFLICT_ERROR };
      default:
        return {
          ready: false,
          errorReason: requestFailureMessageFs(err, FS_FAILURE_REQUEST_ERROR),
        };
    }
  }
}
