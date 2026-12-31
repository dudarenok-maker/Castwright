import { describe, it, expect, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useKeyBinding } from '../../lib/keybindings';
import { librarySlice } from '../../store/library-slice';
import { accountSlice } from '../../store/account-slice';
import { LibraryGrid } from './library-grid';

vi.mock('../../modals/cover-picker', () => ({
  CoverPicker: (props: {
    open: boolean;
    onPicked: (choice: { coverImageUrl: string }) => void;
  }) =>
    props.open ? (
      <button onClick={() => props.onPicked({ coverImageUrl: '/cover?v=2' })}>stub pick</button>
    ) : null,
}));
import type { ActiveAnalysisSummary, LibraryAuthor, LibraryBook } from '../../lib/types';
import type { EditBookMetaPatch } from '../../modals/edit-book-meta';

const makeBook = (bookId: string, title: string): LibraryBook => ({
  bookId, title, author: 'A. Kell', series: 'The Ninth House', seriesPosition: 1,
  isStandalone: false, status: 'complete', chapterCount: 10, completedChapters: 10,
  characterCount: 8, voiceCount: 8, lastWorkedOn: 'today', coverGradient: ['#000', '#fff'], tags: [],
});

function renderGrid(
  authors: LibraryAuthor[],
  over: {
    onEditBook?: (b: LibraryBook, p: EditBookMetaPatch) => Promise<void>;
    onOpenBook?: (b: LibraryBook) => void;
  } = {},
) {
  const store = configureStore({
    reducer: { account: accountSlice.reducer, library: librarySlice.reducer },
    preloadedState: {
      library: {
        loaded: true,
        error: null,
        authors,
        books: authors.flatMap((a) => a.series.flatMap((s) => s.books)),
        pausedSnapshots: {},
      },
    },
  });
  return render(
    <Provider store={store}>
      <LibraryGrid
        loaded
        isLibraryEmpty={false}
        authors={authors}
        activeBookId={null}
        onOpenBook={over.onOpenBook ?? vi.fn()}
        onDeleteBook={vi.fn()}
        onReparseBook={vi.fn()}
        onReplaceManuscript={vi.fn()}
        onEditBook={over.onEditBook ?? vi.fn()}
        onStartNew={vi.fn()}
        onOpenSeriesMemory={vi.fn()}
      />
    </Provider>,
  );
}

/* #7017 — a damaged row and a healthy one can have the same bookId. */
it('an open Delete dialog does not move to the other book with the same id when its own row goes', () => {
  const damaged: LibraryBook = { ...makeBook('b1', 'Book'), status: 'unreadable', idFromFolder: true };
  const healthy: LibraryBook = { ...makeBook('b1', 'Renamed'), idFromFolder: false };
  const authors = (books: LibraryBook[]): LibraryAuthor[] => [
    { name: 'A. Kell', series: [{ name: 'The Ninth House', books }] },
  ];
  const store = configureStore({ reducer: { account: accountSlice.reducer, library: librarySlice.reducer } });
  const grid = (books: LibraryBook[]) => (
    <Provider store={store}>
      <LibraryGrid
        loaded
        isLibraryEmpty={false}
        authors={authors(books)}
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
  const view = render(grid([damaged, healthy]));
  fireEvent.click(screen.getAllByLabelText('Book options')[0]);
  fireEvent.click(screen.getByRole('button', { name: /Delete book/i }));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  view.rerender(grid([healthy]));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getAllByText('Renamed').length).toBeGreaterThan(0);
});

const sm = {
  carriedCount: 5, bespokeCount: 4, designedCount: 4, confirmedBookCount: 3, spanBooks: 3,
  perBook: [
    { bookId: 'b1', index: 1, principalCount: 8, carriedPresent: 5 },
    { bookId: 'b2', index: 2, principalCount: 9, carriedPresent: 5 },
    { bookId: 'b3', index: 3, principalCount: 9, carriedPresent: 5 },
  ],
};

const authorsWith = (seriesMemory: typeof sm | undefined): LibraryAuthor[] => [{
  name: 'A. Kell',
  series: [{ name: 'The Ninth House', seriesMemory, books: [makeBook('b1', 'One')] }],
}];

describe('LibraryGrid series-memory', () => {
  it('renders the series-memory chip + sparkline when seriesMemory is present', () => {
    renderGrid(authorsWith(sm));
    expect(screen.getByTestId('series-memory-chip')).toBeInTheDocument();
    expect(screen.getByTestId('series-sparkline')).toBeInTheDocument();
  });

  it('renders neither when seriesMemory is absent', () => {
    renderGrid(authorsWith(undefined));
    expect(screen.queryByTestId('series-memory-chip')).toBeNull();
    expect(screen.queryByTestId('series-sparkline')).toBeNull();
  });
});

describe('LibraryGrid — language affordance (Task 9, #2246)', () => {
  const unsetBook = (extra: Partial<LibraryBook> = {}): LibraryBook => ({
    ...makeBook('b1', 'One'),
    /* languageSet false but `language` carries the resolved display value
       'en' — exactly the case that must branch on languageSet. */
    languageSet: false,
    language: 'en',
    ...extra,
  });
  const authorsFor = (b: LibraryBook): LibraryAuthor[] => [
    { name: 'A. Kell', series: [{ name: 'The Ninth House', seriesMemory: undefined, books: [b] }] },
  ];

  it('shows the unset affordance when languageSet is false even though language resolves to en (acceptance 1)', () => {
    renderGrid(authorsFor(unsetBook()));
    expect(screen.getByTestId('library-language-unset-b1')).toHaveTextContent('Language unset');
  });

  it('shows the badge when the language is set (acceptance 1)', () => {
    renderGrid(authorsFor(unsetBook({ languageSet: true, language: 'ru' })));
    expect(screen.getByTestId('library-language-badge-b1')).toBeInTheDocument();
    expect(screen.queryByTestId('library-language-unset-b1')).toBeNull();
  });

  it('opens the edit modal in guard mode with the language field empty (acceptances 2 & 4)', () => {
    const onEditBook = vi.fn().mockResolvedValue(undefined);
    renderGrid(authorsFor(unsetBook()), { onEditBook });
    fireEvent.click(screen.getByTestId('library-language-unset-b1'));
    expect(screen.getByTestId('edit-book-language-guard')).toBeInTheDocument();
    // even though the book's `language` resolves to 'en', guard mode starts empty
    expect((screen.getByTestId('edit-book-language') as HTMLSelectElement).value).toBe('');
    expect(onEditBook).not.toHaveBeenCalled();
  });

  it('saving a chosen language calls onEditBook with the language in the patch (acceptance 3)', () => {
    const onEditBook = vi.fn().mockResolvedValue(undefined);
    renderGrid(authorsFor(unsetBook()), { onEditBook });
    fireEvent.click(screen.getByTestId('library-language-unset-b1'));
    fireEvent.change(screen.getByTestId('edit-book-language'), { target: { value: 'ru' } });
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    expect(onEditBook).toHaveBeenCalledTimes(1);
    expect(onEditBook.mock.calls[0][1].language).toBe('ru');
  });

  it('the unset affordance carries the 44px min touch target (acceptance 5)', () => {
    renderGrid(authorsFor(unsetBook()));
    const btn = screen.getByTestId('library-language-unset-b1');
    expect(btn.className).toContain('min-h-[44px]');
    expect(btn.className).toContain('fine-pointer:min-h-0');
  });
});

describe('LibraryGrid Add-book tile', () => {
  it('Add-book tile mirrors hover with group-active, no resting peach (fe-39, caveat a)', () => {
    renderGrid(authorsWith(undefined));
    const addBtn = document.querySelector('[data-tour-id="new-book-btn"]') as HTMLElement;
    expect(addBtn).not.toBeNull();
    const circle = addBtn.querySelector('span.rounded-full') as HTMLElement;
    expect(circle).not.toBeNull();
    // mirrors present
    expect(circle.className).toContain('group-active:bg-peach');
    expect(circle.className).toContain('group-active:border-peach');
    expect(circle.className).toContain('group-active:text-on-peach');
    expect(circle.className).toContain('group-hover:text-on-peach');
    // resting appearance intact
    expect(circle.className).toContain('bg-white');
    expect(circle.className).toContain('border-ink/10');
    // caveat (a): peach only ever appears as a variant, never bare
    // (regex requires start-or-whitespace before the token, so `group-hover:bg-peach`
    //  and `group-active:bg-peach` — preceded by ':' — do NOT match)
    expect(circle.className).not.toMatch(/(^|\s)bg-peach(\s|$)/);
    expect(circle.className).not.toMatch(/(^|\s)border-peach(\s|$)/);
    expect(circle.className).not.toMatch(/(^|\s)text-white(\s|$)/);
  });
});

describe('LibraryGrid cover override (#4013)', () => {
  it('gives way to a newer cover URL from the store', () => {
    const store = configureStore({
      reducer: { account: accountSlice.reducer, library: librarySlice.reducer },
    });
    const view = (coverImageUrl: string) => {
      const book = { ...makeBook('b1', 'One'), coverImageUrl };
      return (
        <Provider store={store}>
          <LibraryGrid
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
    const src = () => screen.getByTestId('book-cover-b1').getAttribute('src');

    fireEvent.click(screen.getByRole('button', { name: /book options/i }));
    fireEvent.click(screen.getByText(/find cover image/i));
    fireEvent.click(screen.getByRole('button', { name: 'stub pick' }));
    expect(src()).toBe('/cover?v=2');

    rerender(view('/cover?v=3'));
    expect(src()).toBe('/cover?v=3');
  });
});

/* #5968 — an unusable cover URL (blob: from mock upload, javascript:) must fall
   back to the title, not render a src-less <img> that never fires `error`. */
describe('LibraryGrid — unusable cover URL (#5968)', () => {
  it.each(['blob:http://localhost/abc', 'javascript:alert(1)'])(
    'renders the title fallback and no <img> for %s',
    (coverImageUrl) => {
      renderGrid(
        authorsWith(undefined).map((a) => ({
          ...a,
          series: a.series.map((s) => ({
            ...s,
            books: s.books.map((b) => ({ ...b, coverImageUrl })),
          })),
        })),
      );
      expect(screen.queryByTestId('book-cover-b1')).toBeNull();
      expect(screen.getByRole('heading', { name: 'One' })).toBeInTheDocument();
    },
  );
});

describe('LibraryGrid — the title is a button (#6860)', () => {
  it('opens the book exactly once from a click on the title', () => {
    const onOpenBook = vi.fn();
    renderGrid(authorsWith(undefined), { onOpenBook });
    fireEvent.click(screen.getByRole('button', { name: 'One' }));
    expect(onOpenBook).toHaveBeenCalledTimes(1);
  });

  it('still opens the book from a click elsewhere on the card', () => {
    const onOpenBook = vi.fn();
    renderGrid(authorsWith(undefined), { onOpenBook });
    fireEvent.click(screen.getByText('Chapters'));
    expect(onOpenBook).toHaveBeenCalledTimes(1);
  });

  it('keeps Space from the global play/pause shortcut', async () => {
    const playPause = vi.fn();
    const onOpenBook = vi.fn();
    renderHook(() => useKeyBinding('Space', playPause));
    renderGrid(authorsWith(undefined), { onOpenBook });
    screen.getByRole('button', { name: 'One' }).focus();
    await userEvent.keyboard(' ');
    expect(playPause).not.toHaveBeenCalled();
    expect(onOpenBook).toHaveBeenCalledTimes(1);
  });
});

/* #7017 — no route finds a book by an id that came from its folder name: everything
   but Delete fails, or reaches a healthy book with the same id. */
describe('a row whose id came from its folder', () => {
  const healthy: LibraryBook = { ...makeBook('b1', 'Renamed'), idFromFolder: false };
  const rowOf = (over: Partial<LibraryBook>): LibraryBook => ({ ...makeBook('b1', 'Book'), idFromFolder: true, ...over });
  function renderRows(books: LibraryBook[], activeBookId: string | null = null) {
    const authors: LibraryAuthor[] = [{ name: 'A. Kell', series: [{ name: 'The Ninth House', books }] }];
    const store = configureStore({
      reducer: { account: accountSlice.reducer, library: librarySlice.reducer },
      preloadedState: {
        library: {
          loaded: true, error: null, authors, books,
          pausedSnapshots: { b1: { bookId: 'b1', state: 'paused' } as ActiveAnalysisSummary },
        },
      },
    });
    const on = { onOpenBook: vi.fn(), onDeleteBook: vi.fn(), onReparseBook: vi.fn(), onReplaceManuscript: vi.fn(), onEditBook: vi.fn() };
    render(
      <Provider store={store}>
        <LibraryGrid loaded isLibraryEmpty={false} authors={authors} activeBookId={activeBookId} onStartNew={vi.fn()} {...on} />
      </Provider>,
    );
    return on;
  }
  const cardOf = (title: string) => screen.getAllByText(title)[0].closest('article')!;

  it.each(['unreadable', 'complete', 'not_analysed'] as const)(
    '%s: the title is plain text, so neither a click nor a key on it opens anything',
    async (status) => {
      const user = userEvent.setup();
      const on = renderRows([rowOf({ status }), healthy]);
      const rowNow = () => cardOf('Book');
      const title = within(rowNow()).getByText('Book', { selector: 'p, button' });
      expect(within(rowNow()).queryByRole('button', { name: 'Book' })).toBeNull();
      await user.click(title);
      await user.keyboard('{Enter}');
      await user.keyboard(' ');
      expect(on.onOpenBook).not.toHaveBeenCalled();
      expect(title).not.toHaveFocus();
      expect(title).not.toHaveClass('cursor-pointer');
      /* The menu and its Delete stay reachable by keyboard. */
      within(rowNow()).getByLabelText('Book options').focus();
      await user.keyboard('{Enter}');
      within(rowNow()).getByRole('button', { name: /Delete book/ }).focus();
      await user.keyboard('{Enter}');
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(on.onOpenBook).not.toHaveBeenCalled();
    },
  );

  it('an ordinary row beside a locked one still opens from its title, by click and by Enter', async () => {
    const user = userEvent.setup();
    const on = renderRows([rowOf({ status: 'unreadable' }), healthy]);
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
  ] as const)('%s: a click opens nothing, the menu has only Delete, and the card says what to do', (status, note, loses) => {
    const on = renderRows([rowOf({ status }), healthy]);
    const card = cardOf('Book');
    fireEvent.click(card);
    expect(on.onOpenBook).not.toHaveBeenCalled();
    expect(card).not.toHaveClass('cursor-pointer');
    expect(within(card).getByText(note)).toBeInTheDocument();
    expect(within(card).queryByText(/Open to begin|ready to listen/)).toBeNull();
    expect(within(card).queryByRole('button', { name: /Language unset/ })).toBeNull();
    fireEvent.click(within(card).getByLabelText('Book options'));
    expect(within(card).getAllByRole('button').map((b) => b.textContent!.trim())).toEqual(['', 'Delete book']);
    fireEvent.click(within(card).getByRole('button', { name: /Delete book/ }));
    expect(within(screen.getByRole('dialog')).getByText(loses)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Delete book/ }));
    expect(on.onDeleteBook).toHaveBeenCalledWith(expect.objectContaining({ title: 'Book', idFromFolder: true }));
  });

  it('the healthy book with the same id keeps every action and its own badge', () => {
    const on = renderRows([rowOf({ status: 'unreadable' }), healthy]);
    const card = cardOf('Renamed');
    fireEvent.click(within(card).getByLabelText('Book options'));
    for (const name of [/Edit details/, /Find cover image/, /Re-parse manuscript/, /Replace manuscript/, /Delete book/]) {
      expect(within(card).getByRole('button', { name })).toBeInTheDocument();
    }
    fireEvent.click(within(card).getByRole('button', { name: /Delete book/ }));
    expect(within(screen.getByRole('dialog')).queryByText(/in this folder/)).toBeNull();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Cancel/ }));
    fireEvent.click(card);
    expect(on.onOpenBook).toHaveBeenCalledWith(healthy);
    expect(screen.getAllByTestId('paused-badge-b1')).toHaveLength(1);
    expect(within(card).getByTestId('paused-badge-b1')).toBeInTheDocument();
  });

  it('only the healthy card is marked as the open book', () => {
    renderRows([rowOf({ status: 'unreadable' }), healthy], 'b1');
    expect(within(cardOf('Renamed')).getByText('Open')).toBeInTheDocument();
    expect(within(cardOf('Book')).queryByText('Open')).toBeNull();
  });
});
