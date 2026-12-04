/* Test-only: prepare a take and commit it in one call, for tests that need a
   finalized chapter on disk. Production writers keep the two halves apart
   (#4320): `prepareChapterAudio` with no lock, then `commitTake` inside a
   book-op span, against a base take id for a partial writer. This helper passes
   no base, so it never compare-and-swaps, and it does not retry. */

import {
  finalizeResultOf,
  prepareChapterAudio,
  type FinalizeChapterAudioInput,
  type FinalizeChapterAudioResult,
} from '../audio/finalize-chapter-write.js';
import {
  TakeRepairPendingError,
  commitTake,
  discardStaged,
  releaseStaging,
  type CommitTakeOptions,
} from '../workspace/chapter-take.js';
import { BOOK_GONE, withBookOp } from '../workspace/book-op-lock.js';

export async function finalizeChapterAudioWrite(
  input: FinalizeChapterAudioInput & { review?: CommitTakeOptions['review'] },
): Promise<FinalizeChapterAudioResult> {
  const { signal } = new AbortController();
  const { review, ...prepareInput } = input;
  const { staged, audioQa } = await prepareChapterAudio(prepareInput, signal);
  /* False once `commitTake` has taken the staged set over: it removes or
     installs it, or leaves it named by a journal. */
  let ownsStaged = true;
  try {
    const committed = await withBookOp(
      input.bookId,
      async (book) => {
        ownsStaged = false;
        const result = await commitTake(book, staged, {
          base: undefined,
          startTakeId: null,
          signal,
          review,
        });
        if (result.outcome === 'retry' || result.outcome === 'record-step-failed') ownsStaged = true;
        return result;
      },
      { backfill: false, hintDir: input.bookDir },
    );
    if (committed === BOOK_GONE) throw new Error('Book not found.');
    if (committed.outcome === 'committed') return finalizeResultOf(committed, audioQa);
    if (committed.outcome === 'record-step-failed') throw committed.err;
    throw new TakeRepairPendingError();
  } finally {
    if (ownsStaged) {
      await discardStaged(staged);
      releaseStaging(staged.takeId);
    }
  }
}
