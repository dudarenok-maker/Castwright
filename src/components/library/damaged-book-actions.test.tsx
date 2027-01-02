/* #7012 — a damaged book offers its own snapshots, on the grid card and on the table row. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider, useSelector, type TypedUseSelectorHook } from 'react-redux';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../../lib/api';
import { librarySlice } from '../../store/library-slice';
import { accountSlice } from '../../store/account-slice';
import { bookMetaSlice } from '../../store/book-meta-slice';
import { notificationsSlice } from '../../store/notifications-slice';
import type { BackupSnapshot, LibraryAuthor, LibraryBook } from '../../lib/types';
import { DamagedBookActions } from './damaged-book-actions';
import { LibraryGrid } from './library-grid';
import { LibraryTable } from './library-table';

vi.mock('../../lib/api', () => ({
  api: {
    listBookBackups: vi.fn(),
    restoreBookBackup: vi.fn(),
    getLibrary: vi.fn(),
  },
}));

const list = vi.mocked(api.listBookBackups);
const restore = vi.mocked(api.restoreBookBackup);
const getLibrary = vi.mocked(api.getLibrary);

const OLDER: BackupSnapshot = { file: 'state.old.json', sizeBytes: 1, createdAt: '2026-05-01T08:00:00.000Z' };
const NEWER: BackupSnapshot = { file: 'state.new.json', sizeBytes: 1, createdAt: '2026-06-01T08:00:00.000Z' };
const day = (s: BackupSnapshot) => new Date(s.createdAt).toLocaleString();
const IN_USE = 'The book is in use by another program. Try again.';
const NONE = /No snapshot was found for this book\. Import a full backup \(\.zip\) or the manuscript/;

const row = (over: Partial<LibraryBook> = {}): LibraryBook => ({
  bookId: 'a__s__book',
  title: 'Book',
  author: 'A',
  series: 'S',
  seriesPosition: 1,
  isStandalone: false,
  status: 'unreadable',
  idFromFolder: true,
  folder: 'A/S/Book',
  chapterCount: 0,
  completedChapters: 0,
  characterCount: 0,
  voiceCount: 0,
  lastWorkedOn: 'today',
  coverGradient: ['#000', '#fff'],
  tags: [],
  ...over,
});

function makeStore() {
  return configureStore({
    reducer: {
      account: accountSlice.reducer,
      library: librarySlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
  });
}

const authorsOf = (books: LibraryBook[]): LibraryAuthor[] => [{ name: 'A', series: [{ name: 'S', books }] }];

function renderView(view: 'grid' | 'table', books: LibraryBook[]) {
  const store = makeStore();
  const onOpenBook = vi.fn();
  const props = {
    loaded: true,
    isLibraryEmpty: false,
    authors: authorsOf(books),
    activeBookId: null,
    onOpenBook,
    onDeleteBook: vi.fn(),
    onReparseBook: vi.fn(),
    onReplaceManuscript: vi.fn(),
    onEditBook: vi.fn(),
    onStartNew: vi.fn(),
  };
  render(<Provider store={store}>{view === 'grid' ? <LibraryGrid {...props} /> : <LibraryTable {...props} />}</Provider>);
  return { store, onOpenBook };
}

const useAppSelector: TypedUseSelectorHook<ReturnType<ReturnType<typeof makeStore>['getState']>> = useSelector;
const dialog = () => screen.getByRole('dialog');

/** Open the list, choose the row with `snapshot`'s date, and confirm. */
async function restoreFrom(user: ReturnType<typeof userEvent.setup>, button: HTMLElement, snapshot: BackupSnapshot) {
  await user.click(button);
  const item = within(dialog()).getByText(day(snapshot)).closest('li')!;
  await user.click(within(item).getByRole('button', { name: `Restore the snapshot from ${day(snapshot)}` }));
  expect(dialog()).toHaveTextContent(`Restore the snapshot from ${day(snapshot)}?`);
  await user.click(within(dialog()).getByRole('button', { name: 'Restore' }));
}

beforeEach(() => {
  vi.resetAllMocks();
  list.mockResolvedValue([NEWER, OLDER]);
  restore.mockResolvedValue({ bookId: 'real-id' });
  getLibrary.mockResolvedValue({ authors: authorsOf([]) });
});

describe.each(['grid', 'table'] as const)('a damaged book in the %s view', (view) => {
  it('says what is wrong and lists its snapshots by date, newest first', async () => {
    const user = userEvent.setup();
    renderView(view, [row()]);
    expect(screen.getByText(/Castwright can't read this book's main file\. Your audio and manuscript are still in its folder\./)).toBeInTheDocument();
    expect(screen.getByText('Damaged')).toBeInTheDocument();
    const button = await screen.findByRole('button', { name: 'Restore a snapshot' });
    expect(button).toHaveClass('min-h-[44px]', 'fine-pointer:min-h-0');
    expect(screen.getByText('Restore it before you import the same book again.')).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith('a__s__book', true, 'A/S/Book');
    await user.click(button);
    expect(within(dialog()).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      `${day(NEWER)}Restore`,
      `${day(OLDER)}Restore`,
    ]);
  });

  it('says there is no snapshot when the server answers with an empty list', async () => {
    list.mockResolvedValue([]);
    renderView(view, [row()]);
    expect(await screen.findByText(NONE)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restore a snapshot' })).toBeNull();
  });

  it("for a book in use shows the server's sentence, not the no-snapshot text, and tries again", async () => {
    const user = userEvent.setup();
    list.mockRejectedValueOnce(new Error(IN_USE));
    renderView(view, [row()]);
    expect(await screen.findByText(IN_USE)).toBeInTheDocument();
    expect(screen.queryByText(NONE)).toBeNull();
    const again = screen.getByRole('button', { name: 'Try again' });
    expect(again).toHaveClass('min-h-[44px]', 'fine-pointer:min-h-0');
    await user.click(again);
    expect(await screen.findByRole('button', { name: 'Restore a snapshot' })).toBeInTheDocument();
    expect(screen.queryByText(IN_USE)).toBeNull();
  });

  it('restores with both parameters, marks the returned id and reads the library again', async () => {
    const user = userEvent.setup();
    const { store, onOpenBook } = renderView(view, [row()]);
    await restoreFrom(user, await screen.findByRole('button', { name: 'Restore a snapshot' }), OLDER);
    await waitFor(() => expect(store.getState().library.loaded).toBe(true));
    expect(restore).toHaveBeenCalledWith('a__s__book', 'state.old.json', true, 'A/S/Book');
    expect(getLibrary).toHaveBeenCalledTimes(1);
    expect(store.getState().bookMeta.needsFullRead).toEqual({ 'real-id': 1 });
    expect(onOpenBook).not.toHaveBeenCalled();
  });

  it('reads the library again after a failed restore too, and says why it failed', async () => {
    const user = userEvent.setup();
    restore.mockRejectedValue(new Error('backup is corrupt'));
    const { store } = renderView(view, [row()]);
    await restoreFrom(user, await screen.findByRole('button', { name: 'Restore a snapshot' }), NEWER);
    expect(await screen.findByRole('alert')).toHaveTextContent('backup is corrupt');
    expect(getLibrary).toHaveBeenCalledTimes(1);
    expect(store.getState().bookMeta.needsFullRead).toEqual({ 'a__s__book': 1 });
  });

  it('says that the book may need a new analysis, without the corrections to lines', async () => {
    const user = userEvent.setup();
    renderView(view, [row()]);
    await user.click(await screen.findByRole('button', { name: 'Restore a snapshot' }));
    await user.click(screen.getByRole('button', { name: `Restore the snapshot from ${day(NEWER)}` }));
    expect(dialog()).toHaveTextContent(
      'If your saved lines may not fit its chapters, the book must be analysed again, and your corrections to lines are not carried over.',
    );
    expect(dialog()).not.toHaveTextContent('different import');
  });

  it('marks a snapshot of another import, and asks the question of the normal restore (#7018)', async () => {
    const user = userEvent.setup();
    list.mockResolvedValue([{ ...NEWER, otherImport: true }, OLDER]);
    renderView(view, [row()]);
    await user.click(await screen.findByRole('button', { name: 'Restore a snapshot' }));
    const [marked, plain] = within(dialog()).getAllByRole('listitem');
    expect(marked).toHaveTextContent('from a different import of this book');
    expect(plain).not.toHaveTextContent('different import');
    await user.click(within(marked).getByRole('button'));
    expect(dialog()).toHaveTextContent(/This snapshot is from a different import of this book\..*the book must be analysed again.*Restore it\?/);
    await user.click(within(dialog()).getByRole('button', { name: 'Restore' }));
    expect(restore).toHaveBeenCalledWith('a__s__book', NEWER.file, true, 'A/S/Book');
  });

  it('with two rows of one id, restores the row that was clicked', async () => {
    const user = userEvent.setup();
    renderView(view, [row(), row({ title: 'Other', folder: 'A/S/Other' })]);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Restore a snapshot' })).toHaveLength(2));
    await restoreFrom(user, screen.getAllByRole('button', { name: 'Restore a snapshot' })[1], NEWER);
    expect(restore.mock.calls).toEqual([['a__s__book', 'state.new.json', true, 'A/S/Other']]);
  });

  it('does not offer snapshots on an ordinary row', () => {
    renderView(view, [row({ status: 'complete', idFromFolder: false })]);
    expect(list).not.toHaveBeenCalled();
  });
});

/** The real library around one row, so that what is read again shows. */
function renderLive(book: LibraryBook) {
  const store = makeStore();
  store.dispatch(librarySlice.actions.hydrate({ authors: authorsOf([book]) }));
  function Row() {
    const books = useAppSelector((s) => s.library.authors.flatMap((a) => a.series.flatMap((x) => x.books)));
    return (
      <>
        {books.map((b) =>
          b.status === 'unreadable' ? <DamagedBookActions key={b.bookId} book={b} /> : <p key={b.bookId}>fine: {b.title}</p>,
        )}
      </>
    );
  }
  render(
    <Provider store={store}>
      <Row />
    </Provider>,
  );
  return store;
}
const HEALTHY = row({ bookId: 'real-id', status: 'complete', idFromFolder: false, folder: undefined });
const notFound = () => Object.assign(new Error('book not found'), { status: 404 });

describe('a row that is no longer what the page shows', () => {
  it('reads the library again when the list says "book not found": the healthy book appears', async () => {
    list.mockRejectedValue(notFound());
    getLibrary.mockResolvedValue({ authors: authorsOf([HEALTHY]) });
    renderLive(row());
    expect(await screen.findByText('fine: Book')).toBeInTheDocument();
    expect(screen.queryByText('book not found')).toBeNull();
    expect(getLibrary).toHaveBeenCalledTimes(1);
  });

  it('still damaged after that: says why, asks once, and "Try again" asks again', async () => {
    const user = userEvent.setup();
    list.mockRejectedValueOnce(notFound());
    getLibrary.mockResolvedValue({ authors: authorsOf([row()]) });
    renderLive(row());
    expect(await screen.findByText('book not found')).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Restore a snapshot' })).toBeInTheDocument();
    expect(getLibrary).toHaveBeenCalledTimes(1);
  });

  it('does not read the library again for a book in use', async () => {
    list.mockRejectedValue(Object.assign(new Error(IN_USE), { status: 503 }));
    renderLive(row());
    expect(await screen.findByText(IN_USE)).toBeInTheDocument();
    expect(getLibrary).not.toHaveBeenCalled();
  });

  it('a restore that failed after the snapshot went in still says why', async () => {
    const user = userEvent.setup();
    restore.mockRejectedValue(new Error('the rest failed'));
    getLibrary.mockResolvedValue({ authors: authorsOf([HEALTHY]) });
    const store = renderLive(row());
    await restoreFrom(user, await screen.findByRole('button', { name: 'Restore a snapshot' }), NEWER);
    expect(await screen.findByText('fine: Book')).toBeInTheDocument();
    await waitFor(() =>
      expect(store.getState().notifications.toasts).toEqual([
        expect.objectContaining({ kind: 'error', message: '“Book”: the rest failed' }),
      ]),
    );
  });

  it('a failed restore whose row stays says it there, not in a toast', async () => {
    const user = userEvent.setup();
    restore.mockRejectedValue(new Error('backup is corrupt'));
    getLibrary.mockResolvedValue({ authors: authorsOf([row()]) });
    const store = renderLive(row());
    await restoreFrom(user, await screen.findByRole('button', { name: 'Restore a snapshot' }), NEWER);
    expect(await screen.findByRole('alert')).toHaveTextContent('backup is corrupt');
    await screen.findByRole('button', { name: 'Restore a snapshot' });
    expect(store.getState().notifications.toasts).toEqual([]);
  });
});

/* A damaged row has no click of its own today, so the parent here is what shows the stop. */
it('no click inside it reaches the card around it: button, dialogs or Try again', async () => {
  const user = userEvent.setup();
  const open = vi.fn();
  list.mockRejectedValueOnce(new Error(IN_USE));
  render(
    <Provider store={makeStore()}>
      <div onClick={open}>
        <DamagedBookActions book={row()} />
      </div>
    </Provider>,
  );
  await user.click(await screen.findByRole('button', { name: 'Try again' }));
  await restoreFrom(user, await screen.findByRole('button', { name: 'Restore a snapshot' }), NEWER);
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
  expect(open).not.toHaveBeenCalled();
});
