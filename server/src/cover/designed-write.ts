/* #4013 (plan 302) — writing the designed cover of a book that exists. */

import { BOOK_GONE, peekBook, withBookOp } from '../workspace/book-op-lock.js';
import { updateStateAtDir } from '../workspace/book-state-update.js';
import { coverImagePath } from '../workspace/paths.js';
import type { BookStateJson } from '../workspace/scan.js';
import { renderDesignedCover, type DesignedCoverInput } from './designed.js';
import { DesignedCoverError } from './fonts.js';
import { deterministicGradient } from './gradient.js';
import { designedInputFromFields } from './staging-previews.js';
import { writeCoverFile } from './write-file.js';

export function designedFieldsFromState(state: BookStateJson, bookId: string): DesignedCoverInput {
  return designedInputFromFields(
    {
      title: state.title,
      author: state.author,
      series: state.series,
      seriesPosition: state.seriesPosition,
      isStandalone: state.isStandalone,
      language: state.language ?? null,
    },
    state.coverGradient ?? deterministicGradient(bookId),
  );
}

/** Write `bytes` as the book's designed cover, if `when` accepts the cover it has
    now. Call inside the caller's `withBookOp`. The file and the state stamp land
    in one state-json span. Resolves whether it wrote. */
export async function commitDesignedCoverLocked(
  bookDir: string,
  bytes: Buffer,
  when: (current: BookStateJson['coverImage']) => boolean,
): Promise<boolean> {
  return updateStateAtDir(
    bookDir,
    (state) => {
      if (!when(state.coverImage)) return null;
      const version = Date.now();
      state.coverImage = {
        source: 'designed',
        version,
        fetchedAt: new Date(version).toISOString(),
      };
      state.updatedAt = new Date().toISOString();
      return state;
    },
    { beforeWrite: () => writeCoverFile(coverImagePath(bookDir), bytes) },
  );
}

/** Give a book that has no cover its designed one. Best-effort: never rejects. */
export async function writeDesignedCover(bookId: string, hintDir: string): Promise<void> {
  try {
    const peeked = await peekBook(bookId, hintDir);
    if (!peeked || peeked.state.coverImage) return;
    const fields = designedFieldsFromState(peeked.state, bookId);
    /* The render stays outside the lock. */
    let bytes = await renderDesignedCover(fields);
    const written = await withBookOp(
      bookId,
      async ({ bookDir, state }) => {
        const current = designedFieldsFromState(state, bookId);
        if (JSON.stringify(current) !== JSON.stringify(fields)) {
          bytes = await renderDesignedCover(current);
        }
        return commitDesignedCoverLocked(bookDir, bytes, (cover) => cover === undefined);
      },
      { hintDir: peeked.bookDir },
    );
    if (written === BOOK_GONE || !written) return;
    console.log(`[cover] wrote the designed cover for ${bookId}`);
  } catch (e) {
    const kind = e instanceof DesignedCoverError ? ` (${e.kind})` : '';
    console.warn(`[cover] designed cover failed for ${bookId}${kind}: ${(e as Error).message}`);
  }
}
