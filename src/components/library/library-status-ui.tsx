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
  return book.idFromFolder ? `folder:${book.author}/${book.series}/${book.title}` : book.bookId;
}

/** What a row says instead of its actions when no route can find its book (#7017): its id
 *  came from its folder name, so a request for it answers 404, or reaches a healthy book
 *  that has the same id. Only Delete knows which row is meant. Null for every other row. */
export function cannotOpenNote(book: LibraryBook): string | null {
  if (!book.idFromFolder) return null;
  return book.status === 'not_analysed'
    ? "This folder has a manuscript but no book details, so it can't be opened. Add the manuscript as a new book, then delete this one."
    : "This book's details are damaged, so it can't be opened. Import a full backup (.zip) of it, or its manuscript, then delete this one.";
}

export type StatusMeta = {
  color: 'library' | 'warning' | 'peach' | 'success' | 'danger';
  label: string;
  icon: JSX.Element;
};

export const STATUS_UI: Record<LibraryBookStatus, StatusMeta> = {
  not_analysed: {
    color: 'library',
    label: 'Ready to analyse',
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
    label: 'State unreadable',
    icon: <IconWarning className="w-3.5 h-3.5" />,
  },
  orphaned: {
    color: 'danger',
    label: 'Manuscript missing',
    icon: <IconWarning className="w-3.5 h-3.5" />,
  },
};
