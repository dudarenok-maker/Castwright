// Pairs with docs/features/archive/21-book-library.md and 73-library-search-tags.md

import { describe, expect, it } from 'vitest';
import {
  librarySlice,
  libraryActions,
  selectAllTags,
  filterBooks,
  selectPresentLanguages,
  languageLabel,
  LANGUAGE_LABELS,
  findSeriesBookIds,
} from './library-slice';
import { bookMetaActions } from './book-meta-slice';
import type { LibraryBook, LibraryResponse } from '../lib/types';

const book = (overrides: Partial<LibraryBook> & Pick<LibraryBook, 'bookId'>): LibraryBook => ({
  title: overrides.bookId,
  author: 'Anon',
  series: '',
  seriesPosition: null,
  isStandalone: true,
  status: 'not_analysed',
  chapterCount: 0,
  completedChapters: 0,
  characterCount: 0,
  voiceCount: 0,
  lastWorkedOn: '2026-05-13',
  coverGradient: ['#000', '#fff'],
  tags: [],
  ...overrides,
});

const responseWith = (...books: LibraryBook[]): LibraryResponse => ({
  authors: [
    {
      name: 'Anon',
      series: [{ name: '', books }],
    },
  ],
});

describe('librarySlice — initial state', () => {
  it('starts empty and not loaded', () => {
    expect(librarySlice.getInitialState()).toEqual({
      loaded: false,
      error: null,
      authors: [],
      books: [],
      pausedSnapshots: {},
    });
  });
});

describe('librarySlice — hydrate', () => {
  it('flattens the author/series tree into a flat books list and marks loaded', () => {
    const start = librarySlice.getInitialState();
    const next = librarySlice.reducer(
      start,
      libraryActions.hydrate({
        authors: [
          {
            name: 'A',
            series: [
              { name: 'S1', books: [book({ bookId: 'b1' }), book({ bookId: 'b2' })] },
              { name: 'S2', books: [book({ bookId: 'b3' })] },
            ],
          },
          { name: 'B', series: [{ name: '', books: [book({ bookId: 'b4' })] }] },
        ],
      }),
    );
    expect(next.loaded).toBe(true);
    expect(next.books.map((b) => b.bookId)).toEqual(['b1', 'b2', 'b3', 'b4']);
    expect(next.authors).toHaveLength(2);
  });

  it('replaces prior content on rehydrate', () => {
    let s = librarySlice.reducer(
      undefined,
      libraryActions.hydrate(responseWith(book({ bookId: 'old' }))),
    );
    s = librarySlice.reducer(s, libraryActions.hydrate(responseWith(book({ bookId: 'new' }))));
    expect(s.books.map((b) => b.bookId)).toEqual(['new']);
  });
});

describe('librarySlice — addBook (optimistic insert)', () => {
  it('appends a new book to the flat list', () => {
    const start = librarySlice.reducer(
      undefined,
      libraryActions.hydrate(responseWith(book({ bookId: 'a' }))),
    );
    const next = librarySlice.reducer(start, libraryActions.addBook(book({ bookId: 'b' })));
    expect(next.books.map((b) => b.bookId)).toEqual(['a', 'b']);
  });

  it('upserts when bookId already exists rather than duplicating', () => {
    const start = librarySlice.reducer(
      undefined,
      libraryActions.hydrate(responseWith(book({ bookId: 'a', title: 'Old Title' }))),
    );
    const next = librarySlice.reducer(
      start,
      libraryActions.addBook(book({ bookId: 'a', title: 'New Title' })),
    );
    expect(next.books).toHaveLength(1);
    expect(next.books[0].title).toBe('New Title');
  });
});

/* Plan 73 — selectAllTags + filterBooks tests. The orchestrator
   composes these to drive the search input + chip-filter row. */
describe('librarySlice — selectAllTags (plan 73)', () => {
  function makeState(books: LibraryBook[]) {
    return {
      library: {
        loaded: true,
        error: null,
        authors: [],
        books,
        pausedSnapshots: {},
      },
    };
  }
  it('returns sorted union of tags across every book', () => {
    const s = makeState([
      book({ bookId: 'a', tags: ['favourite', 'series-1'] }),
      book({ bookId: 'b', tags: ['draft', 'series-1'] }),
      book({ bookId: 'c', tags: [] }),
    ]);
    expect(selectAllTags(s)).toEqual(['draft', 'favourite', 'series-1']);
  });
  it('returns [] when no book has tags', () => {
    const s = makeState([book({ bookId: 'a' }), book({ bookId: 'b' })]);
    expect(selectAllTags(s)).toEqual([]);
  });
  it('tolerates a book whose tags field is undefined (legacy disk)', () => {
    const legacy: LibraryBook = book({ bookId: 'legacy' });
    /* Simulate a pre-plan-73 slice payload by dropping the tags
       property — production scan always emits []. */
    delete (legacy as Partial<LibraryBook>).tags;
    const s = makeState([legacy, book({ bookId: 'b', tags: ['foo'] })]);
    expect(selectAllTags(s)).toEqual(['foo']);
  });
});

describe('librarySlice — filterBooks (plan 73)', () => {
  const books = [
    book({ bookId: 'a', title: 'Solway Bay', author: 'Mike D', tags: ['favourite'] }),
    book({ bookId: 'b', title: 'The Northern Star', author: 'Mike D', tags: ['favourite', 'series-1'] }),
    book({ bookId: 'c', title: "Carrick's Compass", author: 'Mike D', tags: ['series-1'] }),
    book({ bookId: 'd', title: 'Twilight Stations', author: 'Other Author', tags: [] }),
  ];
  it('returns every book when search is empty and no tags are active', () => {
    expect(filterBooks(books, '', []).map((b) => b.bookId)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('matches case-insensitive substring against title', () => {
    expect(filterBooks(books, 'northern', []).map((b) => b.bookId)).toEqual(['b']);
  });
  it('matches case-insensitive substring against author', () => {
    expect(filterBooks(books, 'other', []).map((b) => b.bookId)).toEqual(['d']);
  });
  it('trims whitespace before searching', () => {
    expect(filterBooks(books, '   bay   ', []).map((b) => b.bookId)).toEqual(['a']);
  });
  it('filters by single active tag', () => {
    expect(filterBooks(books, '', ['favourite']).map((b) => b.bookId)).toEqual(['a', 'b']);
  });
  it('intersects multiple active tags (book must have every active tag)', () => {
    expect(filterBooks(books, '', ['favourite', 'series-1']).map((b) => b.bookId)).toEqual(['b']);
  });
  it('composes search ∩ tags', () => {
    expect(filterBooks(books, 'star', ['series-1']).map((b) => b.bookId)).toEqual(['b']);
  });
  it('returns [] when search has no matches', () => {
    expect(filterBooks(books, 'zzzzzz', [])).toEqual([]);
  });
  it('returns [] when an active tag matches no book', () => {
    expect(filterBooks(books, '', ['nonexistent'])).toEqual([]);
  });
});

describe('librarySlice — hydrateError (task-11)', () => {
  const reducer = librarySlice.reducer;
  const initialState = librarySlice.getInitialState();

  it('hydrateError sets loaded + error; hydrate clears error', () => {
    let s = reducer(initialState, libraryActions.hydrateError({ message: 'boom', status: 500 }));
    expect(s.loaded).toBe(true);
    expect(s.error).toEqual({ message: 'boom', status: 500 });
    s = reducer(s, libraryActions.hydrate({ authors: [] }));
    expect(s.error).toBeNull();
  });
});

describe('librarySlice — language filter (fe-16)', () => {
  const books = [
    book({ bookId: 'a', title: 'Solway Bay', author: 'Mike D', tags: ['favourite'], language: 'en' }),
    book({ bookId: 'b', title: 'Северный путь', author: 'Mike D', tags: ['series-1'], language: 'ru' }),
    book({ bookId: 'c', title: 'Twilight Stations', author: 'Mike D', tags: ['series-1'] }), // no language → 'en'
    book({ bookId: 'd', title: 'Полночь', author: 'Mike D', tags: [], language: 'ru' }),
  ];

  it('passes through when no languages are active', () => {
    expect(filterBooks(books, '', [], []).map((b) => b.bookId)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('filters by a single active language', () => {
    expect(filterBooks(books, '', [], ['ru']).map((b) => b.bookId)).toEqual(['b', 'd']);
  });
  it("treats a missing language as 'en'", () => {
    expect(filterBooks(books, '', [], ['en']).map((b) => b.bookId)).toEqual(['a', 'c']);
  });
  it('ANDs language with an active tag', () => {
    expect(filterBooks(books, '', ['series-1'], ['ru']).map((b) => b.bookId)).toEqual(['b']);
  });
  it('ANDs language with search', () => {
    expect(filterBooks(books, 'twilight', [], ['ru'])).toEqual([]); // Twilight Stations is 'en'
  });

  it('selectPresentLanguages returns the distinct set, English first', () => {
    expect(selectPresentLanguages(books)).toEqual(['en', 'ru']);
  });
  it('selectPresentLanguages returns a single entry for a one-language library', () => {
    expect(selectPresentLanguages([book({ bookId: 'x' }), book({ bookId: 'y', language: 'en' })])).toEqual([
      'en',
    ]);
  });
  it('languageLabel maps known codes and falls back to the raw code', () => {
    expect(languageLabel('en')).toBe('English');
    expect(languageLabel('ru')).toBe(LANGUAGE_LABELS.ru);
    expect(languageLabel('de')).toBe(LANGUAGE_LABELS.de);
    expect(languageLabel('es')).toBe(LANGUAGE_LABELS.es);
    expect(languageLabel('fr')).toBe(LANGUAGE_LABELS.fr);
    expect(languageLabel('pt')).toBe('pt');
  });
});

/* Powers the Drift Report's "Series" scope toggle — series membership
   comes from the already-loaded library scan, no server round-trip. */
describe('findSeriesBookIds', () => {
  const authors: LibraryResponse['authors'] = [
    {
      name: 'Della Renwick',
      series: [
        {
          name: 'The Hollow Tide',
          books: [
            book({ bookId: 'book-A' }),
            book({ bookId: 'book-B' }),
            book({ bookId: 'book-C' }),
          ],
        },
      ],
    },
    {
      name: 'Someone Else',
      series: [{ name: 'Standalone Shelf', books: [book({ bookId: 'book-D' })] }],
    },
  ];

  it('returns every book id in the same series as the given book', () => {
    expect(findSeriesBookIds(authors, 'book-B')).toEqual(['book-A', 'book-B', 'book-C']);
  });

  it('returns just the book itself when its series has only one book', () => {
    expect(findSeriesBookIds(authors, 'book-D')).toEqual(['book-D']);
  });

  it('returns just the book itself when the book is not found in the library', () => {
    expect(findSeriesBookIds(authors, 'unknown-book')).toEqual(['unknown-book']);
  });

  /* #7017 */
  it('takes the series of the healthy book, not of a damaged row with the same id', () => {
    const twin = book({ bookId: 'book-A', idFromFolder: true });
    const before = { name: 'Zed', series: [{ name: 'Old Shelf', books: [twin, book({ bookId: 'book-X' })] }] };
    expect(findSeriesBookIds([before, ...authors], 'book-A')).toEqual(['book-A', 'book-B', 'book-C']);
  });

  it('returns an empty array for a null bookId', () => {
    expect(findSeriesBookIds(authors, null)).toEqual([]);
  });
});

/* #7017 — a damaged row's id is made from its folder name, and a healthy book can have it too. */
describe('librarySlice — a damaged row and a healthy one with one id', () => {
  const damaged = book({ bookId: 'b1', title: 'Book', status: 'unreadable', idFromFolder: true });
  const healthy = book({ bookId: 'b1', title: 'Renamed', status: 'complete', idFromFolder: false });
  const load = (...books: LibraryBook[]) => librarySlice.reducer(undefined, libraryActions.hydrate(responseWith(...books)));
  const titles = (s: ReturnType<typeof load>) => s.authors[0].series[0].books.map((b) => b.title);

  it.each([[[damaged, healthy]], [[healthy, damaged]]])('the by-id list holds only the healthy one; the library shows both', (rows) => {
    const s = load(...rows);
    expect(s.books.map((b) => b.title)).toEqual(['Renamed']);
    expect(titles(s)).toHaveLength(2);
  });

  it('a damaged row with an id of its own stays in the by-id list', () => {
    const other = book({ bookId: 'b2', idFromFolder: false });
    expect(load(damaged, other).books.map((b) => b.bookId)).toEqual(['b1', 'b2']);
  });

  it('a new title or cover of the healthy book does not land on the damaged row', () => {
    let s = load(damaged, healthy);
    s = librarySlice.reducer(s, bookMetaActions.commitFieldsLanded({ bookId: 'b1', landed: { title: 'Renamed again' } } as never));
    s = librarySlice.reducer(s, libraryActions.setCoverUrl('b1', '/cover?v=2'));
    expect(titles(s)).toEqual(['Book', 'Renamed again']);
    expect(s.authors[0].series[0].books.map((b) => b.coverImageUrl)).toEqual([undefined, '/cover?v=2']);
    expect(s.books[0]).toMatchObject({ title: 'Renamed again', coverImageUrl: '/cover?v=2' });
  });
});
