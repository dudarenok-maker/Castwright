/* LibraryTable — series grouping, Standalones pseudo-section,
   per-row callbacks, collapse, and empty-state branches.

   Pairs with docs/features/archive/76-library-table-view.md. The card view
   (library-grid) carries its own coverage in book-library.test.tsx;
   these specs lock the table-specific seams. */

import { describe, it, expect, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useKeyBinding } from '../../lib/keybindings';
import { librarySlice } from '../../store/library-slice';
import { accountSlice } from '../../store/account-slice';
import { LibraryTable } from './library-table';

vi.mock('../../modals/cover-picker', () => ({
  CoverPicker: (props: {
    open: boolean;
    onPicked: (choice: { coverImageUrl: string }) => void;
  }) =>
    props.open ? (
      <button onClick={() => props.onPicked({ coverImageUrl: '/cover?v=2' })}>stub pick</button>
    ) : null,
}));
import type { LibraryAuthor, LibraryBook, LibrarySeries } from '../../lib/types';

function makeBook(over: Partial<LibraryBook> & Pick<LibraryBook, 'bookId' | 'title'>): LibraryBook {
  const base: LibraryBook = {
    bookId: over.bookId,
    title: over.title,
    author: 'Test Author',
    series: 'Test Series',
    seriesPosition: 1,
    isStandalone: false,
    status: 'complete',
    chapterCount: 10,
    completedChapters: 10,
    characterCount: 5,
    voiceCount: 5,
    lastWorkedOn: 'today',
    coverGradient: ['#000', '#fff'],
    runtime: '5h 0m',
    tags: [],
  };
  return { ...base, ...over };
}

function renderTable(opts: {
  authors: LibraryAuthor[];
  isLibraryEmpty?: boolean;
  loaded?: boolean;
  activeBookId?: string | null;
  onOpenBook?: (b: LibraryBook) => void;
  onDeleteBook?: (b: LibraryBook) => void;
  onReparseBook?: (b: LibraryBook) => void;
  onReplaceManuscript?: (b: LibraryBook, file: File) => void;
  onEditBook?: (b: LibraryBook) => Promise<void>;
  onStartNew?: () => void;
  onOpenSeriesMemory?: (s: LibrarySeries) => void;
}) {
  const store = configureStore({
    reducer: { account: accountSlice.reducer, library: librarySlice.reducer },
    preloadedState: {
      library: {
        loaded: opts.loaded ?? true,
        error: null,
        authors: opts.authors,
        books: opts.authors.flatMap((a) => a.series.flatMap((s) => s.books)),
        pausedSnapshots: {},
      },
    },
  });
  return render(
    <Provider store={store}>
      <LibraryTable
        loaded={opts.loaded ?? true}
        isLibraryEmpty={opts.isLibraryEmpty ?? opts.authors.length === 0}
        authors={opts.authors}
        activeBookId={opts.activeBookId ?? null}
        onOpenBook={opts.onOpenBook ?? vi.fn()}
        onDeleteBook={opts.onDeleteBook ?? vi.fn()}
        onReparseBook={opts.onReparseBook ?? vi.fn()}
        onReplaceManuscript={opts.onReplaceManuscript ?? vi.fn()}
        onEditBook={opts.onEditBook ?? vi.fn().mockResolvedValue(undefined)}
        onStartNew={opts.onStartNew ?? vi.fn()}
        onOpenSeriesMemory={opts.onOpenSeriesMemory}
      />
    </Provider>,
  );
}

describe('LibraryTable — empty / skeleton branches', () => {
  it('renders the skeleton when loaded is false', () => {
    renderTable({ authors: [], loaded: false, isLibraryEmpty: true });
    expect(screen.getByTestId('library-skeleton')).toBeInTheDocument();
  });

  it('renders the empty library state when there are zero authors', () => {
    renderTable({ authors: [], isLibraryEmpty: true });
    expect(screen.getByText(/your library is empty/i)).toBeInTheDocument();
  });

  it('renders the no-filter-match copy when library is non-empty but every group is empty', () => {
    /* Library has authors and was loaded, but the filter has stripped
       every series' books — same shape the orchestrator hands the
       grid when an active filter hides everything. */
    const author: LibraryAuthor = { name: 'Empty Author', series: [] };
    renderTable({ authors: [author], isLibraryEmpty: false });
    expect(screen.getByTestId('library-no-filter-match')).toBeInTheDocument();
  });
});

describe('LibraryTable — series grouping', () => {
  it('renders each series under its author + series header', () => {
    const authors: LibraryAuthor[] = [
      {
        name: 'Author One',
        series: [
          {
            name: 'Series Alpha',
            books: [makeBook({ bookId: 'a1', title: 'Alpha One', seriesPosition: 1 })],
          },
          {
            name: 'Series Beta',
            books: [makeBook({ bookId: 'b1', title: 'Beta One', seriesPosition: 1 })],
          },
        ],
      },
    ];
    renderTable({ authors });
    expect(screen.getByTestId('library-table-section-Author One::Series Alpha')).toBeInTheDocument();
    expect(screen.getByTestId('library-table-section-Author One::Series Beta')).toBeInTheDocument();
  });

  it('collects standalones from every author into a single "Standalones" group', () => {
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [
          {
            name: 'Series One',
            books: [
              makeBook({ bookId: 'sa1', title: 'A Standalone', isStandalone: true, seriesPosition: null }),
              makeBook({ bookId: 'a1', title: 'A One', seriesPosition: 1 }),
            ],
          },
        ],
      },
      {
        name: 'Author B',
        series: [
          {
            name: 'Series Two',
            books: [
              makeBook({ bookId: 'sb1', title: 'B Standalone', isStandalone: true, seriesPosition: null }),
            ],
          },
        ],
      },
    ];
    renderTable({ authors });
    const standalones = screen.getByTestId('library-table-section-__standalones__');
    expect(standalones).toBeInTheDocument();
    expect(within(standalones).getByText('A Standalone')).toBeInTheDocument();
    expect(within(standalones).getByText('B Standalone')).toBeInTheDocument();
    expect(within(standalones).getByText('Standalones')).toBeInTheDocument();
  });

  it('omits the Standalones group when no standalones survive the filter', () => {
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [
          { name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One' })] },
        ],
      },
    ];
    renderTable({ authors });
    expect(screen.queryByTestId('library-table-section-__standalones__')).not.toBeInTheDocument();
  });

  it('prefixes series-position into the title column for non-standalone rows', () => {
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [
          { name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One', seriesPosition: 4 })] },
        ],
      },
    ];
    renderTable({ authors });
    const row = screen.getByTestId('library-table-row-a1');
    expect(row).toHaveTextContent(/#4/);
    expect(row).toHaveTextContent('A One');
  });
});

describe('LibraryTable — interactions', () => {
  it('fires onOpenBook when a row is clicked', () => {
    const onOpenBook = vi.fn();
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [{ name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One' })] }],
      },
    ];
    renderTable({ authors, onOpenBook });
    fireEvent.click(screen.getByTestId('library-table-row-a1'));
    expect(onOpenBook).toHaveBeenCalledTimes(1);
    expect(onOpenBook.mock.calls[0][0].bookId).toBe('a1');
  });

  it('does NOT fire onOpenBook when the kebab menu is clicked', () => {
    const onOpenBook = vi.fn();
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [{ name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One' })] }],
      },
    ];
    renderTable({ authors, onOpenBook });
    fireEvent.click(screen.getByLabelText(/Actions for A One/));
    expect(onOpenBook).not.toHaveBeenCalled();
  });

  it('collapses and expands a series header on click', () => {
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [{ name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One' })] }],
      },
    ];
    renderTable({ authors });
    /* Initially expanded — row is in the DOM. */
    expect(screen.getByTestId('library-table-row-a1')).toBeInTheDocument();
    const section = screen.getByTestId('library-table-section-Author A::S');
    const header = within(section).getByRole('button', { name: /S/ });
    fireEvent.click(header);
    /* After collapse — row gone. */
    expect(screen.queryByTestId('library-table-row-a1')).not.toBeInTheDocument();
    /* Re-expand restores it. */
    fireEvent.click(header);
    expect(screen.getByTestId('library-table-row-a1')).toBeInTheDocument();
  });

  it('opens the Delete confirm dialog from the kebab menu and routes confirm → onDeleteBook', () => {
    const onDeleteBook = vi.fn();
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [{ name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One' })] }],
      },
    ];
    renderTable({ authors, onDeleteBook });
    fireEvent.click(screen.getByLabelText(/Actions for A One/));
    fireEvent.click(screen.getByRole('button', { name: /Delete book/i }));
    /* ConfirmDialog renders with the confirmLabel button. */
    const confirmButtons = screen.getAllByRole('button', { name: /Delete book/i });
    /* The dialog's confirm button is the LAST in the DOM (the menu's
       trigger has closed already). */
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    expect(onDeleteBook).toHaveBeenCalledTimes(1);
  });

  /* #7017 — a damaged row and a healthy one can have the same bookId. */
  it('an open Delete dialog does not move to the other book with the same id when its own row goes', () => {
    const damaged = makeBook({ bookId: 'a1', title: 'Book', status: 'unreadable', idFromFolder: true });
    const healthy = makeBook({ bookId: 'a1', title: 'Renamed', idFromFolder: false });
    const store = configureStore({ reducer: { account: accountSlice.reducer, library: librarySlice.reducer } });
    const table = (books: LibraryBook[]) => (
      <Provider store={store}>
        <LibraryTable
          loaded
          isLibraryEmpty={false}
          authors={[{ name: 'Author A', series: [{ name: 'S', books }] }]}
          activeBookId={null}
          onOpenBook={vi.fn()}
          onDeleteBook={vi.fn()}
          onReparseBook={vi.fn()}
          onReplaceManuscript={vi.fn()}
          onEditBook={vi.fn()}
          onStartNew={vi.fn()}
        />
      </Provider>
    );
    const view = render(table([damaged, healthy]));
    fireEvent.click(screen.getByLabelText('Actions for Book'));
    fireEvent.click(screen.getByRole('button', { name: /Delete book/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    view.rerender(table([healthy]));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Renamed')).toBeInTheDocument();
  });

  it('delete confirm dialog warns that listening history will be removed (fs-16/D14)', () => {
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [{ name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One' })] }],
      },
    ];
    renderTable({ authors });
    fireEvent.click(screen.getByLabelText(/Actions for A One/));
    fireEvent.click(screen.getByRole('button', { name: /Delete book/i }));
    expect(screen.getByText(/listening history/i)).toBeInTheDocument();
  });

  it('opens the Edit modal from the kebab menu', () => {
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [{ name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One' })] }],
      },
    ];
    renderTable({ authors });
    fireEvent.click(screen.getByLabelText(/Actions for A One/));
    fireEvent.click(screen.getByRole('button', { name: /^Edit details$/i }));
    /* EditBookMetaModal renders an "Edit details" eyebrow paragraph + a
       Close button. Both anchor that the modal mounted; the Close button
       is the more stable selector across modal-shell refactors. */
    expect(screen.getByRole('button', { name: /^Close$/i })).toBeInTheDocument();
  });

  it('renders the cover <img> overlay when book.coverImageUrl is set', () => {
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [
          {
            name: 'S',
            books: [
              makeBook({
                bookId: 'a1',
                title: 'A One',
                coverImageUrl: '/api/books/a1/cover',
              }),
            ],
          },
        ],
      },
    ];
    renderTable({ authors });
    const img = screen.getByTestId('book-table-cover-a1') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/api/books/a1/cover');
  });

  it('renders the "Open" pill on the row that matches activeBookId', () => {
    const authors: LibraryAuthor[] = [
      {
        name: 'Author A',
        series: [{ name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One' })] }],
      },
    ];
    renderTable({ authors, activeBookId: 'a1' });
    const row = screen.getByTestId('library-table-row-a1');
    expect(within(row).getByText(/Open/i)).toBeInTheDocument();
  });

  it('Replace manuscript… menu item → file upload → confirm → calls onReplaceManuscript', () => {
    const onReplaceManuscript = vi.fn();
    const book = makeBook({ bookId: 'a1', title: 'A One' });
    const authors: LibraryAuthor[] = [
      { name: 'Author A', series: [{ name: 'S', books: [book] }] },
    ];
    renderTable({ authors, onReplaceManuscript });

    /* Open the kebab menu. */
    fireEvent.click(screen.getByLabelText(/Actions for A One/));
    /* Click "Replace manuscript…" — this triggers a hidden file input click. */
    fireEvent.click(screen.getByRole('button', { name: /Replace manuscript…/i }));

    /* Simulate a file being chosen via the hidden input. */
    const input = screen.getByTestId('replace-manuscript-input') as HTMLInputElement;
    const file = new File(['content'], 'new-manuscript.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    fireEvent.change(input);

    /* Click the confirm button in the ConfirmDialog. */
    const confirmBtns = screen.getAllByRole('button', { name: /Replace manuscript/i });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);

    expect(onReplaceManuscript).toHaveBeenCalledTimes(1);
    expect(onReplaceManuscript.mock.calls[0][0]).toBe(book);
    expect(onReplaceManuscript.mock.calls[0][1]).toBe(file);
  });
});

const SUMMARY = {
  carriedCount: 8, bespokeCount: 5, designedCount: 5,
  confirmedBookCount: 3, spanBooks: 3, perBook: [],
};

describe('LibraryTable — series-memory chip (fe-41)', () => {
  const authorsWith = (seriesMemory: typeof SUMMARY | undefined): LibraryAuthor[] => [
    {
      name: 'Marin Vale',
      series: [
        {
          name: 'Northern Coast Trilogy',
          seriesMemory,
          books: [makeBook({ bookId: 'n1', title: 'North One', seriesPosition: 1 })],
        },
      ],
    },
  ];

  it('renders the compact chip (no books clause) for a series with seriesMemory', () => {
    renderTable({ authors: authorsWith(SUMMARY) });
    const chip = screen.getByTestId('series-memory-chip');
    expect(chip).toHaveTextContent('Your cast · 8 voices');
    expect(chip).not.toHaveTextContent('books');
  });

  it('renders no chip when the series has no seriesMemory', () => {
    renderTable({ authors: authorsWith(undefined) });
    expect(screen.queryByTestId('series-memory-chip')).toBeNull();
  });

  it('renders no chip in the Standalones section', () => {
    const authors: LibraryAuthor[] = [
      { name: 'A', series: [{ name: 'S', seriesMemory: SUMMARY,
        books: [makeBook({ bookId: 's1', title: 'Solo', isStandalone: true })] }] },
    ];
    renderTable({ authors });
    expect(screen.queryByTestId('series-memory-chip')).toBeNull();
  });

  it('clicking the chip fires onOpenSeriesMemory without toggling collapse', () => {
    const onOpenSeriesMemory = vi.fn();
    renderTable({ authors: authorsWith(SUMMARY), onOpenSeriesMemory });
    // chip scoped by testid (the section also has the collapse button) — R3-2
    fireEvent.click(screen.getByTestId('series-memory-chip'));
    expect(onOpenSeriesMemory).toHaveBeenCalledTimes(1);
    expect(onOpenSeriesMemory.mock.calls[0][0].name).toBe('Northern Coast Trilogy');
    // collapse did NOT fire: the book row is still present
    expect(screen.getByText('North One')).toBeInTheDocument();
  });
});
describe('LibraryTable — language affordance (Task 9, #2246)', () => {
  const unsetBook = (bookId = 'a1'): LibraryBook =>
    /* languageSet false but `language` carries the resolved display value 'en' —
       the exact case that must branch on languageSet, not language. */
    makeBook({ bookId, title: 'A One', languageSet: false, language: 'en' });
  const authorsFor = (book: LibraryBook): LibraryAuthor[] => [
    { name: 'Author A', series: [{ name: 'S', books: [book] }] },
  ];

  it('shows the unset affordance when languageSet is false even though language resolves to en (acceptance 1)', () => {
    renderTable({ authors: authorsFor(unsetBook()) });
    expect(screen.getByTestId('library-language-unset-a1')).toHaveTextContent('Language unset');
  });

  it('shows the badge when the language is set (acceptance 1)', () => {
    renderTable({ authors: authorsFor(makeBook({ bookId: 'a1', title: 'A One', languageSet: true, language: 'ru' })) });
    expect(screen.getByTestId('library-language-badge-a1')).toBeInTheDocument();
    expect(screen.queryByTestId('library-language-unset-a1')).toBeNull();
  });

  it('opens the edit modal in guard mode with the language field empty (acceptances 2 & 4)', () => {
    renderTable({ authors: authorsFor(unsetBook()) });
    fireEvent.click(screen.getByTestId('library-language-unset-a1'));
    expect(screen.getByTestId('edit-book-language-guard')).toBeInTheDocument();
    // even though the book's `language` resolves to 'en', guard mode starts empty
    expect((screen.getByTestId('edit-book-language') as HTMLSelectElement).value).toBe('');
  });

  it('saving a chosen language calls onEditBook with the language in the patch (acceptance 3)', () => {
    const onEditBook = vi.fn().mockResolvedValue(undefined);
    renderTable({ authors: authorsFor(unsetBook()), onEditBook });
    fireEvent.click(screen.getByTestId('library-language-unset-a1'));
    fireEvent.change(screen.getByTestId('edit-book-language'), { target: { value: 'ru' } });
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    expect(onEditBook).toHaveBeenCalledTimes(1);
    expect(onEditBook.mock.calls[0][1].language).toBe('ru');
  });

  it('the unset affordance carries the 44px min touch target (acceptance 5)', () => {
    renderTable({ authors: authorsFor(unsetBook()) });
    const btn = screen.getByTestId('library-language-unset-a1');
    expect(btn.className).toContain('min-h-[44px]');
    expect(btn.className).toContain('fine-pointer:min-h-0');
  });
});


describe('LibraryTable cover override (#4013)', () => {
  it('gives way to a newer cover URL from the store', () => {
    const store = configureStore({
      reducer: { account: accountSlice.reducer, library: librarySlice.reducer },
    });
    const view = (coverImageUrl: string) => {
      const book = { ...makeBook({ bookId: 'b1', title: 'One' }), coverImageUrl };
      return (
        <Provider store={store}>
          <LibraryTable
            loaded
            isLibraryEmpty={false}
            authors={[{ name: book.author, series: [{ name: book.series, books: [book] }] }]}
            activeBookId={null}
            onOpenBook={vi.fn()}
            onDeleteBook={vi.fn()}
            onReparseBook={vi.fn()}
            onReplaceManuscript={vi.fn()}
            onEditBook={vi.fn()}
            onStartNew={vi.fn()}
            onOpenSeriesMemory={vi.fn()}
          />
        </Provider>
      );
    };
    const { rerender } = render(view('/cover?v=1'));
    const src = () => screen.getByTestId('book-table-cover-b1').getAttribute('src');

    fireEvent.click(screen.getByRole('button', { name: /actions for/i }));
    fireEvent.click(screen.getByText(/find cover image/i));
    fireEvent.click(screen.getByRole('button', { name: 'stub pick' }));
    expect(src()).toBe('/cover?v=2');

    rerender(view('/cover?v=3'));
    expect(src()).toBe('/cover?v=3');
  });
});

/* #5968 — an unusable cover URL falls back to the gradient, with no <img>. */
describe('LibraryTable — unusable cover URL (#5968)', () => {
  it.each(['blob:http://localhost/abc', 'javascript:alert(1)'])(
    'renders no cover <img> for %s',
    (coverImageUrl) => {
      renderTable({
        authors: [
          {
            name: 'Author A',
            series: [
              { name: 'S', books: [makeBook({ bookId: 'a1', title: 'A One', coverImageUrl })] },
            ],
          },
        ],
      });
      expect(screen.getByText('A One')).toBeInTheDocument();
      expect(screen.queryByTestId('book-table-cover-a1')).toBeNull();
    },
  );
});

describe('LibraryTable — the title is a button (#6860)', () => {
  const authors: LibraryAuthor[] = [
    {
      name: 'Author One',
      series: [{ name: 'Series Alpha', books: [makeBook({ bookId: 'a1', title: 'Alpha One' })] }],
    },
  ];

  it('opens the book exactly once from a click on the title', () => {
    const onOpenBook = vi.fn();
    renderTable({ authors, onOpenBook });
    fireEvent.click(screen.getByRole('button', { name: 'Alpha One' }));
    expect(onOpenBook).toHaveBeenCalledTimes(1);
  });

  it('still opens the book from a click elsewhere on the row', () => {
    const onOpenBook = vi.fn();
    renderTable({ authors, onOpenBook });
    fireEvent.click(screen.getByText('today'));
    expect(onOpenBook).toHaveBeenCalledTimes(1);
  });

  it('keeps the series number outside the button', () => {
    renderTable({ authors });
    expect(screen.getByRole('button', { name: 'Alpha One' })).toHaveTextContent(/^Alpha One$/);
    expect(screen.getByText('#1').closest('button')).toBeNull();
  });

  it('keeps Space from the global play/pause shortcut', async () => {
    const playPause = vi.fn();
    const onOpenBook = vi.fn();
    renderHook(() => useKeyBinding('Space', playPause));
    renderTable({ authors, onOpenBook });
    screen.getByRole('button', { name: 'Alpha One' }).focus();
    await userEvent.keyboard(' ');
    expect(playPause).not.toHaveBeenCalled();
    expect(onOpenBook).toHaveBeenCalledTimes(1);
  });
});

/* #7017 — no route finds a book by an id that came from its folder name: everything
   but Delete fails, or reaches a healthy book with the same id. */
describe('LibraryTable — a row whose id came from its folder', () => {
  const healthy = makeBook({ bookId: 'a1', title: 'Renamed', isStandalone: true, idFromFolder: false });
  const authorsWith = (over: Partial<LibraryBook>): LibraryAuthor[] => [
    { name: 'A', series: [{ name: 'S', books: [makeBook({ bookId: 'a1', title: 'Book', isStandalone: true, idFromFolder: true, ...over }), healthy] }] },
  ];
  const rowOf = (title: string) => screen.getByText(title).closest('tr')!;

  it.each(['unreadable', 'complete', 'not_analysed'] as const)(
    '%s: the title is plain text, so neither a click nor a key on it opens anything',
    async (status) => {
      const user = userEvent.setup();
      const on = { onOpenBook: vi.fn(), onDeleteBook: vi.fn() };
      renderTable({ authors: authorsWith({ status }), ...on });
      const rowNow = () => rowOf('Book');
      const title = within(rowNow()).getByText('Book');
      expect(within(rowNow()).queryByRole('button', { name: 'Book' })).toBeNull();
      await user.click(title);
      await user.keyboard('{Enter}');
      await user.keyboard(' ');
      expect(on.onOpenBook).not.toHaveBeenCalled();
      expect(title).not.toHaveFocus();
      expect(title).not.toHaveClass('cursor-pointer');
      /* The menu and its Delete stay reachable by keyboard. */
      within(rowNow()).getByLabelText('Actions for Book').focus();
      await user.keyboard('{Enter}');
      within(rowNow()).getByRole('button', { name: /Delete book/ }).focus();
      await user.keyboard('{Enter}');
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(on.onOpenBook).not.toHaveBeenCalled();
    },
  );

  it('an ordinary row beside a locked one still opens from its title, by click and by Enter', async () => {
    const user = userEvent.setup();
    const on = { onOpenBook: vi.fn(), onDeleteBook: vi.fn() };
    renderTable({ authors: authorsWith({ status: 'unreadable' }), ...on });
    const title = screen.getByRole('button', { name: 'Renamed' });
    await user.click(title);
    await user.keyboard('{Enter}');
    expect(on.onOpenBook).toHaveBeenCalledTimes(2);
    expect(on.onOpenBook).toHaveBeenLastCalledWith(healthy);
  });

  it.each([
    ['unreadable', /can't read this book's details right now.*Reload.*full backup \(\.zip\).*"Import portable bundle"/, /finished audio, cast and voice choices in this folder/],
    ['complete', /^Part of this book's details is missing.*full backup \(\.zip\).*"Import portable bundle"/, /finished audio, cast and voice choices in this folder/],
    ['not_analysed', /no book details.*Add the manuscript as a new book/, /manuscript and anything else in this folder.*only copy/],
  ] as const)('%s: a click opens nothing, the menu has only Delete, and the row says what to do', (status, note, loses) => {
    const onOpenBook = vi.fn();
    const onDeleteBook = vi.fn();
    renderTable({ authors: authorsWith({ status }), onOpenBook, onDeleteBook });
    const row = rowOf('Book');
    fireEvent.click(row);
    expect(onOpenBook).not.toHaveBeenCalled();
    expect(row).not.toHaveClass('cursor-pointer');
    expect(within(row).getByText(note)).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /Language unset/ })).toBeNull();
    fireEvent.click(within(row).getByLabelText('Actions for Book'));
    expect(within(row).getAllByRole('button').map((b) => b.textContent!.trim())).toEqual(['', 'Delete book']);
    fireEvent.click(within(row).getByRole('button', { name: /Delete book/ }));
    expect(within(screen.getByRole('dialog')).getByText(loses)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Delete book/ }));
    expect(onDeleteBook).toHaveBeenCalledWith(expect.objectContaining({ title: 'Book', idFromFolder: true }));
  });

  it('the healthy book with the same id keeps every action, and only it is marked as open', () => {
    const onOpenBook = vi.fn();
    renderTable({ authors: authorsWith({ status: 'unreadable' }), onOpenBook, activeBookId: 'a1' });
    const row = rowOf('Renamed');
    fireEvent.click(within(row).getByLabelText('Actions for Renamed'));
    for (const name of [/Edit details/, /Find cover image/, /Re-parse manuscript/, /Replace manuscript/, /Delete book/]) {
      expect(within(row).getByRole('button', { name })).toBeInTheDocument();
    }
    fireEvent.click(within(row).getByRole('button', { name: /Delete book/ }));
    expect(within(screen.getByRole('dialog')).queryByText(/in this folder/)).toBeNull();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Cancel/ }));
    fireEvent.click(row);
    expect(onOpenBook).toHaveBeenCalledWith(healthy);
    expect(within(row).getByText('Open')).toBeInTheDocument();
    expect(within(rowOf('Book')).queryByText('Open')).toBeNull();
  });
});
