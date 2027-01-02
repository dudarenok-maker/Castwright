/* Status-pill metadata for library cards / table rows.

   Extracted from `library-grid.tsx` so the new `library-table.tsx` can
   render the same status pill (label + icon + colour) without a circular
   import via the grid. The map keys `LibraryBookStatus` 1:1 — the
   `library-status-ui.test.ts` round-trip locks the contract. */

import type { JSX } from 'react';
import {
  IconCheck,
  IconCheckCircle,
  IconPlus,
  IconSpinner,
  IconWarning,
} from '../../lib/icons';
import type { LibraryBook, LibraryBookStatus } from '../../lib/types';

/** React key of a library row. Two rows can have one `bookId` (#7017): with it alone as
 *  the key, one row's open Delete dialog could move to the other book. */
export function libraryRowKey(book: LibraryBook): string {
  return book.idFromFolder ? `folder:${book.folder ?? `${book.author}/${book.series}/${book.title}`}` : book.bookId;
}

/** #7012 — what a damaged row says; `DamagedBookActions` offers what can be done. */
export const DAMAGED_BOOK_NOTE =
  "Castwright can't read this book's main file. Your audio and manuscript are still in its folder.";

/** Said only for a real empty list, on the card, the row and Account. */
export const NO_SNAPSHOT_NOTE =
  'No snapshot was found for this book. Import a full backup (.zip) or the manuscript, then delete the damaged book.';

/** #7018 — a snapshot whose manuscript id is not the book's current one. */
export const OTHER_IMPORT_MARK = 'from a different import of this book';
export const OTHER_IMPORT_WARNING =
  "This snapshot is from a different import of this book. Restoring it replaces this book's chapters and details with that import's. The cast, the audio and the manuscript file stay as they are now, so the book may stop matching its manuscript.";

/** Said before a damaged book is restored: the server judges the saved lines only then. */
export const DAMAGED_RESTORE_ANALYSIS_NOTE =
  'If your saved lines may not fit its chapters, the book must be analysed again, and your corrections to lines are not carried over.';

/** The name of a snapshot's Restore button, which shows only "Restore". */
export const restoreSnapshotLabel = (createdAt: string): string =>
  `Restore the snapshot from ${new Date(createdAt).toLocaleString()}`;

/** What a row says instead of its actions when no route can find its book (#7017): its id
 *  came from its folder name, so a request for it answers 404, or reaches a healthy book
 *  that has the same id. Only Delete, and the snapshot calls of a damaged row (#7012), say
 *  which row is meant. Null for every other row. */
export function cannotOpenNote(book: LibraryBook): string | null {
  if (!book.idFromFolder) return null;
  if (book.status === 'not_analysed') {
    return "This folder has a manuscript but no book details, so it can't be opened. Add the manuscript as a new book, then delete this one.";
  }
  if (book.status === 'unreadable') return DAMAGED_BOOK_NOTE;
  const backup = 'you have a full backup (.zip) of this book, choose "Import portable bundle": the book comes back beside this one.';
  /* Any other status: the details can be read, but name no book id. */
  return `Part of this book's details is missing, so it can't be opened. If ${backup}`;
}

/** What else goes when such a row is deleted (#7017): only its details cannot be read, the
 *  rest of the folder is usually fine. Null for every other row. */
export function deleteAlsoLoses(book: LibraryBook): string | null {
  if (!book.idFromFolder) return null;
  return book.status === 'not_analysed'
    ? 'The manuscript and anything else in this folder are deleted too. If this is your only copy, add it as a new book first: the new book keeps its own copy.'
    : 'The finished audio, cast and voice choices in this folder are deleted too. Snapshots do not contain them.';
}

export type StatusMeta = {
  color: 'library' | 'warning' | 'peach' | 'success' | 'danger';
  label: string;
  icon: JSX.Element;
};

export const STATUS_UI: Record<LibraryBookStatus, StatusMeta> = {
  not_analysed: {
    color: 'library',
    label: 'Not set up',
    icon: <IconPlus className="w-3.5 h-3.5" />,
  },
  analysing: {
    color: 'library',
    label: 'Analysing',
    icon: <IconSpinner className="w-3.5 h-3.5" />,
  },
  cast_pending: {
    color: 'warning',
    label: 'Cast confirmation',
    icon: <IconCheckCircle className="w-3.5 h-3.5" />,
  },
  voices_pending: {
    color: 'library',
    label: 'Cast ready',
    icon: <IconCheckCircle className="w-3.5 h-3.5" />,
  },
  generating: {
    color: 'peach',
    label: 'Generating',
    icon: <IconSpinner className="w-3.5 h-3.5" />,
  },
  complete: { color: 'success', label: 'Complete', icon: <IconCheck className="w-3.5 h-3.5" /> },
  unreadable: {
    color: 'danger',
    label: 'Damaged',
    icon: <IconWarning className="w-3.5 h-3.5" />,
  },
  orphaned: {
    color: 'danger',
    label: 'Manuscript missing',
    icon: <IconWarning className="w-3.5 h-3.5" />,
  },
};
