/* Library slice — mirror of the on-disk workspace scan.

   Populated by api.getLibrary() and refreshed whenever the user returns to
   the books stage. The library view (book-library.tsx) reads from here
   instead of the static BOOKS seed. */

import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { ActiveAnalysisSummary, LibraryBook, LibraryResponse } from '../lib/types';
import { bookMetaActions } from './book-meta-slice';

export interface LibraryState {
  loaded: boolean;
  /** Non-null when the most recent library fetch failed. Carries the HTTP
   *  status so the books view can offer a recovery path for a 401 instead of
   *  printing the server's raw text. Cleared on a successful hydrate.
   *  `fromServer` is true only when `message` came from the server's own JSON
   *  `{error}` body (ApiError.fromServer, src/lib/api.ts). It selects WHICH
   *  pointer follows book-library.tsx's 401 explanation — the server's
   *  live-port guidance when true, recoveryHint() otherwise — and never
   *  whether that explanation renders: the "no longer authorized" sentence
   *  is unconditional (#2278 review round 4). Without the flag a synthetic
   *  "Library scan failed (401)" would displace a hint that actually has
   *  something to say. */
  error: { message: string; status?: number; fromServer?: boolean } | null;
  authors: LibraryResponse['authors'];
  /** Flat denormalised list for quick lookup by bookId. A row whose id came from
   *  its folder is left out when a healthy book has the same id (#7017): every
   *  route takes that id to mean the healthy one. */
  books: LibraryBook[];
  /** Paused/halted snapshots keyed by bookId, populated by the
   *  cold-boot `getActiveAnalyses()` scan. Kept as a separate map
   *  (rather than projected onto `books[].pausedSnapshot` directly)
   *  so the library-hydrate and snapshot-hydrate effects don't race —
   *  the BookCard reads via a `pausedSnapshotForBook` selector that
   *  looks the snapshot up at render time. */
  pausedSnapshots: Record<string, ActiveAnalysisSummary>;
}

const initialState: LibraryState = {
  loaded: false,
  error: null,
  authors: [],
  books: [],
  pausedSnapshots: {},
};

function flattenAuthors(authors: LibraryResponse['authors']): LibraryBook[] {
  const out: LibraryBook[] = [];
  for (const a of authors) for (const s of a.series) for (const b of s.books) out.push(b);
  return out;
}

function byIdList(authors: LibraryResponse['authors']): LibraryBook[] {
  const all = flattenAuthors(authors);
  const own = new Set(all.filter((b) => !b.idFromFolder).map((b) => b.bookId));
  return all.filter((b) => !b.idFromFolder || !own.has(b.bookId));
}

/** Every copy of one book's entry: the flat list and the `authors` tree. Never a row
    whose id came from its folder: what is written here was read or saved by id. */
function entriesOf(s: LibraryState, bookId: string): LibraryBook[] {
  return [...s.books, ...flattenAuthors(s.authors)].filter((b) => b.bookId === bookId && !b.idFromFolder);
}

/** Book ids sharing a series with `bookId`, per the already-loaded library
    scan (`authors[].series[].books[]`) — no server round-trip needed. Used
    to scope the Voice Drift Detector's "Series" toggle. Returns just
    `[bookId]` when the book isn't found or its series has only one book,
    so callers can treat the result as "the scope" without a separate
    standalone check. */
export function findSeriesBookIds(
  authors: LibraryResponse['authors'],
  bookId: string | null,
): string[] {
  if (!bookId) return [];
  for (const author of authors) {
    for (const series of author.series) {
      if (series.books.some((b) => b.bookId === bookId && !b.idFromFolder)) {
        return series.books.map((b) => b.bookId);
      }
    }
  }
  return [bookId];
}

export const librarySlice = createSlice({
  name: 'library',
  initialState,
  reducers: {
    hydrate: (s, a: PayloadAction<LibraryResponse>) => {
      s.loaded = true;
      s.error = null;
      s.authors = a.payload.authors;
      s.books = byIdList(a.payload.authors);
    },
    /** Sets loaded = true and records the error message so the books view
     *  can render a "Couldn't load — Retry" panel instead of an eternal
     *  skeleton. Cleared by the next successful `hydrate`. */
    hydrateError: (s, a: PayloadAction<{ message: string; status?: number; fromServer?: boolean }>) => {
      s.loaded = true;
      s.error = a.payload;
    },
    /** Optimistically add a book after import. Server scan on next refresh
        is authoritative. */
    addBook: (s, a: PayloadAction<LibraryBook>) => {
      const existing = s.books.findIndex((b) => b.bookId === a.payload.bookId);
      if (existing >= 0) s.books[existing] = a.payload;
      else s.books.push(a.payload);
    },
    /** Point one book at a new cover URL (its `?v=` changed server-side). */
    setCoverUrl: {
      reducer: (s, a: PayloadAction<{ bookId: string; url: string | null }>) => {
        for (const b of entriesOf(s, a.payload.bookId)) b.coverImageUrl = a.payload.url ?? undefined;
      },
      prepare: (bookId: string, url: string | null) => ({ payload: { bookId, url } }),
    },
    /** Replace the paused/halted snapshot map from a single
     *  `getActiveAnalyses()` response. Called from Layout's cold-boot
     *  effect — one network call serves both the top-bar pill hydrate
     *  and the per-card badge hydrate. */
    hydratePausedSnapshots: (s, a: PayloadAction<ActiveAnalysisSummary[]>) => {
      const next: Record<string, ActiveAnalysisSummary> = {};
      for (const snap of a.payload) next[snap.bookId] = snap;
      s.pausedSnapshots = next;
    },
  },
  /* #6424 — the library is re-read only at mount and on the Library screen, so
     each entry's title follows what this tab learns from disk in between: a
     title save that landed, and a full read of the book. */
  extraReducers: (builder) => {
    builder
      .addCase(bookMetaActions.commitFieldsLanded, (s, a) => {
        const { title } = a.payload.landed;
        /* A blank title is not stored: the server keeps the old one. */
        if (!title?.trim()) return;
        for (const b of entriesOf(s, a.payload.bookId)) b.title = title;
      })
      .addCase(bookMetaActions.hydrateFromBookState, (s, a) => {
        const { bookId, state, keepDraft, landedFields } = a.payload;
        /* The read predates a title save that landed after it was issued. */
        if (keepDraft && landedFields?.includes('title')) return;
        for (const b of entriesOf(s, bookId)) b.title = state.title;
      });
  },
});

/** Selector — paused/halted snapshot for a specific book, or null when
 *  the book has no on-disk paused analysis. Used by BookCard to gate
 *  the "Paused — resume?" badge.
 *
 *  Defensive read on `pausedSnapshots` covers a test-harness path where
 *  `preloadedState.library` is constructed without all initial fields
 *  (a real production store always has it via `initialState`). */
export function selectPausedSnapshotForBook(
  state: { library: LibraryState },
  bookId: string,
): ActiveAnalysisSummary | null {
  return state.library.pausedSnapshots?.[bookId] ?? null;
}

/** Plan 73 — sorted union of every tag string across the library.
 *  Drives the library-chrome tag-chip filter row. Stable insertion
 *  order via `localeCompare` so the chip row doesn't shuffle as
 *  books mutate. */
import { createSelector } from '@reduxjs/toolkit';

export const selectAllTags = createSelector(
  [(s: { library: LibraryState }) => s.library.books],
  (books): string[] => {
    const set = new Set<string>();
    for (const b of books) {
      for (const t of b.tags ?? []) set.add(t);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  },
);

/* fe-16 — display labels for the library language filter pills. A book's
   `language` is a BCP-47 code (server pads missing to 'en'); the pill renders
   the human label. Unknown codes fall back to the raw code so a future
   third language still surfaces a (less polished) pill instead of vanishing. */
export const LANGUAGE_LABELS: Record<string, string> = {
  en: 'English',
  ru: 'Русский',
  de: 'Deutsch',
  es: 'Español',
  fr: 'Français',
};

export function languageLabel(code: string): string {
  return LANGUAGE_LABELS[code] ?? code;
}

/** fe-16 — the distinct set of languages present across the library, sorted
 *  with English first then alphabetically. A missing `language` counts as
 *  'en'. The orchestrator renders the language filter pills only when this
 *  returns more than one entry (a single-language library shows no pills). */
export function selectPresentLanguages(books: LibraryBook[]): string[] {
  const set = new Set<string>();
  for (const b of books) set.add(b.language ?? 'en');
  return [...set].sort((a, c) => (a === 'en' ? -1 : c === 'en' ? 1 : a.localeCompare(c)));
}

/** Plan 73 — applies the search + active-tag filters to the library's
 *  flat book list. `search` matches case-insensitively against title
 *  OR author; `activeTags` requires every active tag to be present on
 *  the book (intersection semantics so picking two chips narrows, not
 *  widens). fe-16 — `activeLanguages` (when non-empty) keeps only books
 *  whose language (missing → 'en') is in the set; it ANDs with search +
 *  tags. Empty `search`, `activeTags`, and `activeLanguages` → pass-through.
 *
 *  Lives as a pure helper so it can be exercised in isolation by
 *  library-slice.test.ts and reused from the orchestrator. */
export function filterBooks(
  books: LibraryBook[],
  search: string,
  activeTags: string[],
  activeLanguages: string[] = [],
): LibraryBook[] {
  const q = search.trim().toLowerCase();
  return books.filter((b) => {
    if (q) {
      const hay = `${b.title} ${b.author}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (activeTags.length > 0) {
      const bookTags = b.tags ?? [];
      for (const t of activeTags) {
        if (!bookTags.includes(t)) return false;
      }
    }
    if (activeLanguages.length > 0 && !activeLanguages.includes(b.language ?? 'en')) {
      return false;
    }
    return true;
  });
}

/* srv-2 — flat list of every book in the library, for the Account view's
   backup-restore book picker. Defensive read covers a test-harness path
   where `preloadedState.library` is constructed without all initial
   fields (a real production store always has it via `initialState`). */
/** `books` plus the damaged rows it leaves out because a healthy book has their id (#7012):
    for a picker that names a row by `libraryRowKey`, never by id alone. */
export const selectLibraryRows = createSelector(
  [
    (s: { library?: LibraryState }) => s.library?.books ?? [],
    (s: { library?: LibraryState }) => s.library?.authors ?? [],
  ],
  (books, authors): LibraryBook[] => {
    const own = new Set(books.filter((b) => !b.idFromFolder).map((b) => b.bookId));
    return [...books, ...flattenAuthors(authors).filter((b) => b.idFromFolder && own.has(b.bookId))];
  },
);

export const selectLibraryBooks = createSelector(
  [(s: { library?: LibraryState }) => s.library?.books ?? []],
  (books): LibraryBook[] => books.slice(),
);

export const libraryActions = librarySlice.actions;
