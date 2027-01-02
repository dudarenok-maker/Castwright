/* srv-2 — AccountView Backups card. Asserts the card renders, the
   cadence/retention controls reflect slice state, the enable toggle
   dispatches through to the Save patch, and the restore picker lists a
   selected book's snapshots. Mocks src/lib/api so the api wrappers and
   library hydrate in memory. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { accountSlice, type AccountState } from '../store/account-slice';
import { librarySlice, type LibraryState } from '../store/library-slice';
import { bookMetaSlice } from '../store/book-meta-slice';
import { uiSlice } from '../store/ui-slice';
import { settingsSlice } from '../store/settings-slice';
import { upgradeSlice } from '../store/upgrade-slice';
import { AccountView } from './account';
import type { LibraryBook, UserSettings } from '../lib/types';

vi.mock('../lib/api', () => ({
  api: {
    getUserSettings: vi.fn(),
    putUserSettings: vi.fn(),
    putGeminiKey: vi.fn(),
    listBookBackups: vi.fn(),
    backupBookNow: vi.fn(),
    restoreBookBackup: vi.fn(),
    getLibrary: vi.fn(),
    /* UpgradeCard (inside AccountView) checks for updates on mount; fail-open. */
    getUpdateStatus: vi.fn().mockResolvedValue({
      reachable: false,
      currentVersion: '',
      latestVersion: null,
      updateAvailable: false,
      url: null,
    }),
  },
}));

import { api } from '../lib/api';

const SERVER_FIXTURE: UserSettings = {
  displayName: 'Castwright',
  defaultAnalysisModel: 'gemma-4-31b-it',
  defaultTtsEngine: 'local',
  defaultTtsModelKey: 'coqui-xtts-v2',
  sidecarUrl: 'http://localhost:9000',
  analysisEngine: 'local',
  allowCloudFallback: true,
  ollamaUrl: 'http://localhost:11434',
  workspaceDirOverride: null,
  minorCastMinLines: 3,
  analyzerPhase0Model: null,
  analyzerPhase1Model: null,
  analyzerPhase1MinLagChapters: 10,
  apiKeyStatus: 'unset',
  workspaceRoot: '/users/mike/workspace',
  workspaceSource: 'env',
  corruptSettingsFile: false,
  backupEnabled: true,
  backupCadence: 'daily',
  backupRetention: 14,
};

const SB_BOOK = {
  bookId: 'sb',
  title: 'Solway Bay',
  author: 'Marin Vale',
  series: 'Northern Coast Trilogy',
  seriesPosition: 1,
  isStandalone: false,
  status: 'complete' as const,
  chapterCount: 18,
  completedChapters: 18,
  characterCount: 6,
  voiceCount: 6,
  lastWorkedOn: '2026-05-30',
  coverGradient: ['#6B6663', '#1A1A1A'] as [string, string],
  tags: [],
};

const LIBRARY_FIXTURE: LibraryState = {
  loaded: true,
  error: null,
  authors: [
    {
      name: 'Marin Vale',
      series: [{ name: 'Northern Coast Trilogy', books: [SB_BOOK] }],
    },
  ],
  books: [SB_BOOK],
  pausedSnapshots: {},
};

function renderView(initial: Partial<UserSettings> = {}, library = LIBRARY_FIXTURE) {
  const preloaded: AccountState = {
    ...SERVER_FIXTURE,
    ...initial,
    status: 'idle',
    error: null,
    hydrated: true,
    localAnalyzerModels: [],
    pullableModels: [],
    analyzerCatalog: null,
  };
  const store = configureStore({
    reducer: {
      account: accountSlice.reducer,
      ui: uiSlice.reducer,
      library: librarySlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      settings: settingsSlice.reducer,
      upgrade: upgradeSlice.reducer,
    },
    preloadedState: { account: preloaded, library },
  });
  return {
    store,
    ...render(
      <Provider store={store}>
        <MemoryRouter>
          <AccountView />
        </MemoryRouter>
      </Provider>,
    ),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('AccountView — Backups card (srv-2)', () => {
  /* A snapshot is state.json alone: a restore never brings back cast.json. */
  it('does not promise the cast in a snapshot', () => {
    renderView();
    expect(screen.getByText(/Automatic snapshots of each book's details and chapters/)).not.toHaveTextContent(/cast/i);
  });

  it('says where snapshots are: not in the folder of the book', () => {
    renderView();
    expect(screen.getByText(/Automatic snapshots of each book's details and chapters/)).toHaveTextContent(
      "Snapshots are kept in the .backups folder of your workspace, not in the book's own folder.",
    );
  });

  /* #7017 — a book whose id came from its folder is found only as a damaged one (#7012). */
  it('offers a book that cannot be opened as disabled, and says so', () => {
    const partial = { ...SB_BOOK, bookId: 'dmg', title: 'Partial', idFromFolder: true };
    renderView({}, { ...LIBRARY_FIXTURE, books: [partial, { ...SB_BOOK, idFromFolder: false }] });
    expect(screen.getByRole('option', { name: "Partial (can't be opened)" })).toBeDisabled();
    expect(screen.getByRole('option', { name: 'Solway Bay' })).toBeEnabled();
  });

  it('renders the Backups card with all three controls', () => {
    renderView();
    expect(screen.getByTestId('account-backup-enabled')).toBeInTheDocument();
    expect(screen.getByTestId('account-backup-cadence')).toBeInTheDocument();
    expect(screen.getByTestId('account-backup-retention')).toBeInTheDocument();
  });

  it('reflects the persisted cadence + retention in the controls', () => {
    renderView({ backupCadence: 'weekly', backupRetention: 30 });
    expect((screen.getByTestId('account-backup-cadence') as HTMLSelectElement).value).toBe('weekly');
    expect((screen.getByTestId('account-backup-retention') as HTMLInputElement).value).toBe('30');
  });

  it('renders the enable toggle checked when the preference is true', () => {
    renderView({ backupEnabled: true });
    expect((screen.getByTestId('account-backup-enabled') as HTMLInputElement).checked).toBe(true);
  });

  it('defaults to enabled/daily/14 when the fields are absent (legacy settings file)', () => {
    renderView({ backupEnabled: undefined, backupCadence: undefined, backupRetention: undefined });
    expect((screen.getByTestId('account-backup-enabled') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('account-backup-cadence') as HTMLSelectElement).value).toBe('daily');
    expect((screen.getByTestId('account-backup-retention') as HTMLInputElement).value).toBe('14');
  });

  it('clamps an out-of-range retention to [1, 365]', () => {
    renderView({ backupRetention: 14 });
    const input = screen.getByTestId('account-backup-retention') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '999' } });
    expect(input.value).toBe('365');
    fireEvent.change(input, { target: { value: '0' } });
    expect(input.value).toBe('1');
  });

  it('round-trips the three backup fields through the Save patch', async () => {
    (api.putUserSettings as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...SERVER_FIXTURE,
      backupEnabled: false,
      backupCadence: 'weekly',
      backupRetention: 30,
    });
    const user = userEvent.setup();
    renderView({ backupEnabled: true, backupCadence: 'daily', backupRetention: 14 });

    await user.click(screen.getByTestId('account-backup-enabled'));
    fireEvent.change(screen.getByTestId('account-backup-cadence'), {
      target: { value: 'weekly' },
    });
    fireEvent.change(screen.getByTestId('account-backup-retention'), {
      target: { value: '30' },
    });

    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(api.putUserSettings).toHaveBeenCalledTimes(1);
    });
    const [patch] = (api.putUserSettings as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(patch.backupEnabled).toBe(false);
    expect(patch.backupCadence).toBe('weekly');
    expect(patch.backupRetention).toBe(30);
  });

  it('lists a selected book\'s snapshots from the api', async () => {
    (api.listBookBackups as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { file: 'state.2026-05-31.json', sizeBytes: 18_432, createdAt: '2026-05-31T08:00:00.000Z' },
    ]);
    const user = userEvent.setup();
    renderView();
    await user.selectOptions(screen.getByTestId('account-backup-book-picker'), 'sb');
    await waitFor(() => {
      expect(api.listBookBackups).toHaveBeenCalledWith('sb');
    });
    expect(await screen.findByText('state.2026-05-31.json')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^restore the snapshot from/i })).toBeInTheDocument();
  });

  it('refreshes the library from the server after a successful restore (#424)', async () => {
    (api.listBookBackups as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { file: '20260531-080000.json', sizeBytes: 18_432, createdAt: '2026-05-31T08:00:00.000Z' },
    ]);
    (api.restoreBookBackup as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    /* getLibrary returns the book with a different (restored) title so we can
       assert the slice was re-hydrated, not just that the call fired. */
    (api.getLibrary as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      authors: [
        {
          name: 'Marin Vale',
          series: [
            {
              name: 'Northern Coast Trilogy',
              books: [{ ...SB_BOOK, title: 'Solway Bay (restored)' }],
            },
          ],
        },
      ],
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    const user = userEvent.setup();
    const { store } = renderView();
    await user.selectOptions(screen.getByTestId('account-backup-book-picker'), 'sb');
    await screen.findByText('20260531-080000.json');

    await user.click(screen.getByRole('button', { name: /^restore the snapshot from/i }));

    await waitFor(() => {
      expect(api.restoreBookBackup).toHaveBeenCalledWith('sb', '20260531-080000.json');
    });
    await waitFor(() => {
      expect(api.getLibrary).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(store.getState().library.books[0].title).toBe('Solway Bay (restored)');
    });
    /* #6424 — the restore re-reads the library, so it goes first for titles. */
    expect(store.getState().bookMeta.libraryAhead?.sb).toBe(true);

    confirmSpy.mockRestore();
  });
});

describe('AccountView — snapshots of a different import (#7018)', () => {
  const MARK = 'from a different import of this book';
  const QUESTION =
    "This snapshot is from a different import of this book. Restoring it replaces this book's chapters and details with that import's. The cast, the audio and the manuscript file stay as they are now, so the book may stop matching its manuscript. Restore it?";
  const OWN = { file: '20260102-080000.json', sizeBytes: 100, createdAt: '2026-01-02T08:00:00.000Z' };
  const OTHER = {
    file: '20260101-080000.json',
    sizeBytes: 100,
    createdAt: '2026-01-01T08:00:00.000Z',
    otherImport: true,
  };
  const mocked = (fn: unknown) => fn as ReturnType<typeof vi.fn>;

  async function openList() {
    mocked(api.listBookBackups).mockResolvedValue([OWN, OTHER]);
    mocked(api.restoreBookBackup).mockResolvedValue(undefined);
    mocked(api.getLibrary).mockResolvedValue(null);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const user = userEvent.setup();
    renderView();
    await user.selectOptions(screen.getByTestId('account-backup-book-picker'), 'sb');
    await screen.findByText(OTHER.file);
    const [own, other] = screen.getAllByTestId('account-backup-snapshot');
    const restoreIn = (row: HTMLElement) =>
      within(row).getByRole('button', { name: /^restore the snapshot from/i });
    return { user, own, other, restoreIn, confirmSpy };
  }

  it('marks only the snapshot of a different import', async () => {
    const { own, other, confirmSpy } = await openList();
    expect(other).toHaveTextContent(MARK);
    expect(own).not.toHaveTextContent(MARK);
    confirmSpy.mockRestore();
  });

  it('asks one question of its own for a marked one; Cancel sends nothing', async () => {
    const { user, other, restoreIn, confirmSpy } = await openList();
    await user.click(restoreIn(other));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(QUESTION)).toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.restoreBookBackup).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('Confirm restores the marked one and reads the marks again', async () => {
    const { user, other, restoreIn, confirmSpy } = await openList();
    /* The restore changes the book's import, so the marks swap. */
    mocked(api.listBookBackups).mockResolvedValue([
      { ...OWN, otherImport: true },
      { ...OTHER, otherImport: undefined },
    ]);
    await user.click(restoreIn(other));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(api.restoreBookBackup).toHaveBeenCalledWith('sb', OTHER.file));
    await waitFor(() => {
      const [own, older] = screen.getAllByTestId('account-backup-snapshot');
      expect(own).toHaveTextContent(MARK);
      expect(older).not.toHaveTextContent(MARK);
    });
    expect(api.restoreBookBackup).toHaveBeenCalledTimes(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it('keeps the error of a failed restore on screen', async () => {
    const { user, other, restoreIn, confirmSpy } = await openList();
    mocked(api.restoreBookBackup).mockRejectedValue(new Error('backup is corrupt'));
    await user.click(restoreIn(other));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(api.listBookBackups).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('backup is corrupt')).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it('asks an ordinary snapshot as before', async () => {
    const { user, own, restoreIn, confirmSpy } = await openList();
    await user.click(restoreIn(own));
    expect(confirmSpy).toHaveBeenCalledWith(
      `Restore this book from "${OWN.file}"? The book's current details and chapters will be replaced.`,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.restoreBookBackup).not.toHaveBeenCalled();
    confirmSpy.mockReturnValue(true);
    await user.click(restoreIn(own));
    await waitFor(() => expect(api.restoreBookBackup).toHaveBeenCalledWith('sb', OWN.file));
    confirmSpy.mockRestore();
  });
});

/* Every book's snapshot carries the same name: the sweep stamps them with one `now`. */
describe('AccountView — a list belongs to the book picked now (#7018)', () => {
  const FILE = '20260101-080000.json';
  const snap = (otherImport?: boolean) => ({
    file: FILE,
    sizeBytes: 100,
    createdAt: '2026-01-01T08:00:00.000Z',
    otherImport,
  });
  const OTHER_BOOK = { ...SB_BOOK, bookId: 'nw', title: 'Night Water' };
  const mocked = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const MARK = 'from a different import of this book';

  /* One entry per list read, settled by the test in any order. */
  let reads: {
    book: string;
    answer: (list: unknown[]) => Promise<void>;
    fail: (message: string) => Promise<void>;
  }[] = [];

  beforeEach(() => {
    reads = [];
    mocked(api.listBookBackups).mockImplementation(
      (book: string) =>
        new Promise((resolve, reject) => {
          reads.push({
            book,
            answer: (list) => act(async () => resolve(list)),
            fail: (message) => act(async () => reject(new Error(message))),
          });
        }),
    );
    mocked(api.getLibrary).mockResolvedValue(null);
    mocked(api.restoreBookBackup).mockResolvedValue(undefined);
    mocked(api.backupBookNow).mockResolvedValue({ file: FILE });
  });

  function open() {
    renderView({}, { ...LIBRARY_FIXTURE, books: [SB_BOOK, OTHER_BOOK] });
    const user = userEvent.setup();
    const pick = (id: string) =>
      user.selectOptions(screen.getByTestId('account-backup-book-picker'), id);
    const restoreButton = () => screen.getByRole('button', { name: /^restore the snapshot from/i });
    return { user, pick, restoreButton };
  }
  const row = () => screen.getByTestId('account-backup-snapshot');
  function held<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<T>((a, b) => {
      resolve = a;
      reject = b;
    });
    return { promise, resolve, reject };
  }

  it("a list that arrives after the next book's is dropped", async () => {
    const { pick } = open();
    await pick('sb');
    await pick('nw');
    await reads[1].answer([snap(true)]);
    await reads[0].answer([snap()]);
    expect(row()).toHaveTextContent(MARK);
  });

  it('a list for the book left behind is not shown while the new one loads', async () => {
    const { pick } = open();
    await pick('sb');
    await pick('nw');
    await reads[0].answer([snap()]);
    expect(screen.queryByTestId('account-backup-snapshot')).toBeNull();
    expect(screen.getByText('Loading snapshots…')).toBeInTheDocument();
  });

  it('an older read of the same book does not replace a newer one', async () => {
    const { pick } = open();
    await pick('sb');
    await pick('nw');
    await pick('sb');
    await reads[2].answer([snap(true)]);
    await reads[0].answer([snap()]);
    expect(row()).toHaveTextContent(MARK);
  });

  it('an error for the book left behind is not shown', async () => {
    const { pick } = open();
    await pick('sb');
    await pick('nw');
    await reads[0].fail('list of sb failed');
    expect(screen.queryByText('list of sb failed')).toBeNull();
    expect(screen.getByText('Loading snapshots…')).toBeInTheDocument();
  });

  it.each(['succeeds', 'fails'])(
    'a restore that %s after a switch leaves the other book alone',
    async (outcome) => {
      const restore = held();
      mocked(api.restoreBookBackup).mockReturnValue(restore.promise);
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
      const { user, pick, restoreButton } = open();
      await pick('sb');
      await reads[0].answer([snap()]);
      await user.click(restoreButton());
      await pick('nw');
      await reads[1].answer([snap(true)]);
      await act(async () => {
        if (outcome === 'succeeds') restore.resolve();
        else restore.reject(new Error('backup is corrupt'));
      });
      expect(reads).toHaveLength(2);
      expect(row()).toHaveTextContent(MARK);
      expect(screen.queryByText(/Restored from|backup is corrupt/)).toBeNull();
      confirmSpy.mockRestore();
    },
  );

  it.each(['succeeds', 'fails'])(
    '"Back up now" that %s after a switch leaves the other book alone',
    async (outcome) => {
      const backup = held<{ file: string }>();
      mocked(api.backupBookNow).mockReturnValue(backup.promise);
      const { user, pick } = open();
      await pick('sb');
      await reads[0].answer([snap()]);
      await user.click(screen.getByRole('button', { name: /back up now/i }));
      await pick('nw');
      await reads[1].answer([snap(true)]);
      await act(async () => {
        if (outcome === 'succeeds') backup.resolve({ file: FILE });
        else backup.reject(new Error('no state.json to back up'));
      });
      expect(reads).toHaveLength(2);
      expect(row()).toHaveTextContent(MARK);
      expect(screen.queryByText(/Backup created|no state\.json/)).toBeNull();
    },
  );

  it('shows the result of a restore at once, then reads the same book again', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { user, pick, restoreButton } = open();
    await pick('nw');
    await reads[0].answer([snap()]);
    await user.click(restoreButton());
    /* The new list has not arrived. */
    expect(screen.getByText(`Restored from ${FILE}.`)).toBeInTheDocument();
    expect(api.getLibrary).toHaveBeenCalledTimes(1);
    expect(reads.map((r) => r.book)).toEqual(['nw', 'nw']);
    confirmSpy.mockRestore();
  });

  it('shows why a restore was refused at once, and keeps it when the list arrives', async () => {
    mocked(api.restoreBookBackup).mockRejectedValue(new Error('backup is corrupt'));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { user, pick, restoreButton } = open();
    await pick('sb');
    await reads[0].answer([snap()]);
    await user.click(restoreButton());
    expect(screen.getByText('backup is corrupt')).toBeInTheDocument();
    await reads[1].answer([snap()]);
    expect(screen.getByText('backup is corrupt')).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it('a first list that failed during "Back up now" leaves no error beside its result', async () => {
    const backup = held<{ file: string }>();
    mocked(api.backupBookNow).mockReturnValue(backup.promise);
    const { user, pick } = open();
    await pick('sb');
    await user.click(screen.getByRole('button', { name: /back up now/i }));
    await reads[0].fail('first list failed');
    expect(screen.getByText('first list failed')).toBeInTheDocument();
    await act(async () => backup.resolve({ file: FILE }));
    await reads[1].answer([snap()]);
    expect(screen.getByText('Backup created.')).toBeInTheDocument();
    expect(screen.queryByText('first list failed')).toBeNull();
  });

  it.each(['backup is corrupt', '409: the book is busy'])(
    'a refused restore (%s) with a list read that fails too keeps the rows and the reason',
    async (reason) => {
      mocked(api.restoreBookBackup).mockRejectedValue(new Error(reason));
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
      const { user, pick, restoreButton } = open();
      await pick('sb');
      await reads[0].answer([snap()]);
      await user.click(restoreButton());
      await reads[1].fail('Failed to fetch');
      expect(row()).toHaveTextContent(FILE);
      expect(screen.getByText(reason)).toBeInTheDocument();
      expect(screen.queryByText(/Failed to fetch|No snapshots yet/)).toBeNull();
      confirmSpy.mockRestore();
    },
  );

  it('a refused restore still refreshes the rows when the list can be read', async () => {
    mocked(api.restoreBookBackup).mockRejectedValue(new Error('backup is corrupt'));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { user, pick, restoreButton } = open();
    await pick('sb');
    await reads[0].answer([snap()]);
    await user.click(restoreButton());
    await reads[1].answer([snap(true)]);
    expect(row()).toHaveTextContent(MARK);
    expect(screen.getByText('backup is corrupt')).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it('changing the book closes the question', async () => {
    const { user, pick, restoreButton } = open();
    await pick('sb');
    await reads[0].answer([snap(true)]);
    await user.click(restoreButton());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('account-backup-book-picker'), { target: { value: 'nw' } });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.restoreBookBackup).not.toHaveBeenCalled();
  });
});

describe('AccountView — restoring a damaged book (#7012)', () => {
  const NONE =
    'No snapshot was found for this book. Import a full backup (.zip) or the manuscript, then delete the damaged book.';
  const ANALYSIS =
    'If your saved lines may not fit its chapters, the book must be analysed again, and your corrections to lines are not carried over.';
  const FOLDER = 'Marin Vale/Northern Coast Trilogy/Solway Bay';
  /* Same id as the healthy book, as a renamed and re-imported book leaves it. */
  const DAMAGED = {
    ...SB_BOOK,
    status: 'unreadable' as const,
    idFromFolder: true,
    folder: FOLDER,
  };
  const HEALTHY = { ...SB_BOOK, title: 'Healthy' };
  const RESTORED = { ...SB_BOOK, bookId: 'real', title: 'Restored' };
  const SNAP = { file: '20260101-080000.json', sizeBytes: 100, createdAt: '2026-01-01T08:00:00.000Z' };
  const mocked = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const libraryOf = (...books: LibraryBook[]) => ({
    authors: [{ name: 'Marin Vale', series: [{ name: 'Northern Coast Trilogy', books }] }],
  });

  beforeEach(() => {
    mocked(api.listBookBackups).mockResolvedValue([SNAP]);
    mocked(api.restoreBookBackup).mockResolvedValue({ bookId: 'real' });
    mocked(api.getLibrary).mockResolvedValue(libraryOf(HEALTHY, RESTORED));
  });

  function open() {
    /* Through the real reducer: its flat `books` leaves out a damaged row whose id a healthy
       book has. */
    const library = librarySlice.reducer(
      undefined,
      librarySlice.actions.hydrate(libraryOf(DAMAGED, HEALTHY)),
    );
    const view = renderView({}, library);
    const user = userEvent.setup();
    const picker = screen.getByTestId('account-backup-book-picker') as HTMLSelectElement;
    const pick = (name: string) =>
      user.selectOptions(picker, screen.getByRole('option', { name }));
    const restore = async () => {
      vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
      await user.click(await screen.findByRole('button', { name: /^restore the snapshot from/i }));
    };
    const selected = () => picker.selectedOptions[0].textContent;
    return { ...view, pick, restore, selected };
  }

  it('is in the picker as damaged, with no "Back up now"', async () => {
    const { pick } = open();
    expect(screen.getByRole('option', { name: 'Solway Bay (damaged)' })).toBeEnabled();
    await pick('Solway Bay (damaged)');
    await screen.findByText(SNAP.file);
    expect(screen.queryByRole('button', { name: /back up now/i })).toBeNull();
  });

  it('tells two rows with one id apart', async () => {
    const { pick, selected } = open();
    await pick('Healthy');
    await screen.findByText(SNAP.file);
    expect(api.listBookBackups).toHaveBeenLastCalledWith('sb');
    expect(screen.getByRole('button', { name: /back up now/i })).toBeInTheDocument();
    await pick('Solway Bay (damaged)');
    await waitFor(() =>
      expect(api.listBookBackups).toHaveBeenLastCalledWith('sb', true, FOLDER),
    );
    expect(selected()).toBe('Solway Bay (damaged)');
    expect(screen.queryByRole('button', { name: /back up now/i })).toBeNull();
  });

  it('lists and restores with both parameters, then selects the returned id', async () => {
    const { pick, restore, selected, store } = open();
    await pick('Solway Bay (damaged)');
    await screen.findByText(SNAP.file);
    expect(api.listBookBackups).toHaveBeenCalledWith('sb', true, FOLDER);
    await restore();
    expect(api.restoreBookBackup).toHaveBeenCalledWith('sb', SNAP.file, true, FOLDER);
    await waitFor(() => expect(selected()).toBe('Restored'));
    await waitFor(() => expect(api.listBookBackups).toHaveBeenLastCalledWith('real'));
    expect(screen.getByText(`Restored from ${SNAP.file}.`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /back up now/i })).toBeInTheDocument();
    /* The damaged row is gone: its list is not asked for again. */
    expect(api.listBookBackups).toHaveBeenCalledTimes(2);
    expect(store.getState().bookMeta.libraryAhead?.real).toBe(true);
  });

  it('says what is left when there is no snapshot', async () => {
    mocked(api.listBookBackups).mockResolvedValue([]);
    const { pick } = open();
    await pick('Solway Bay (damaged)');
    expect(await screen.findByText(NONE)).toBeInTheDocument();
  });

  it('shows why the list was refused, not that there is no snapshot', async () => {
    mocked(api.listBookBackups).mockRejectedValue(new Error('in use, try again'));
    const { pick } = open();
    await pick('Solway Bay (damaged)');
    expect(await screen.findByText('in use, try again')).toBeInTheDocument();
    expect(screen.queryByText(NONE)).toBeNull();
  });

  it('after a refused restore reads the library again and keeps the reason', async () => {
    mocked(api.restoreBookBackup).mockRejectedValue(new Error('the book is busy'));
    mocked(api.getLibrary).mockResolvedValue(libraryOf(DAMAGED, HEALTHY));
    const { pick, restore, selected, store } = open();
    await pick('Solway Bay (damaged)');
    await restore();
    await waitFor(() => expect(api.getLibrary).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.listBookBackups).toHaveBeenCalledTimes(2));
    expect(screen.getByText('the book is busy')).toBeInTheDocument();
    expect(selected()).toBe('Solway Bay (damaged)');
    expect(store.getState().bookMeta.libraryAhead?.sb).toBe(true);
  });

  /* The snapshot went into place and the rest failed: the damaged row no longer exists. */
  it('drops the selection, not the reason, when a refused restore left no damaged row', async () => {
    mocked(api.restoreBookBackup).mockRejectedValue(new Error('the rest failed'));
    const { pick, restore, selected } = open();
    await pick('Solway Bay (damaged)');
    await restore();
    await waitFor(() => expect(selected()).toBe('Select a book…'));
    expect(screen.getByText('the rest failed')).toBeInTheDocument();
    expect(screen.queryByTestId('account-backup-snapshot')).toBeNull();
  });

  it('reads the library again when the list says "book not found", and drops the row that is gone', async () => {
    mocked(api.listBookBackups).mockRejectedValue(
      Object.assign(new Error('book not found'), { status: 404 }),
    );
    const { pick, selected } = open();
    await pick('Solway Bay (damaged)');
    await waitFor(() => expect(selected()).toBe('Select a book…'));
    expect(screen.getByText('This book has changed. Pick it again.')).toBeInTheDocument();
    expect(api.getLibrary).toHaveBeenCalledTimes(1);
  });

  it('says that the book may need a new analysis, without the corrections to lines', async () => {
    const { pick } = open();
    await pick('Solway Bay (damaged)');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    await userEvent.click(await screen.findByRole('button', { name: /^restore the snapshot from/i }));
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(ANALYSIS));
  });

  it('asks the question of another import with that sentence (#7018)', async () => {
    mocked(api.listBookBackups).mockResolvedValue([{ ...SNAP, otherImport: true }]);
    const { pick } = open();
    await pick('Solway Bay (damaged)');
    await userEvent.click(await screen.findByRole('button', { name: /^restore the snapshot from/i }));
    expect(screen.getByRole('dialog')).toHaveTextContent('from a different import of this book');
    expect(screen.getByRole('dialog')).toHaveTextContent(ANALYSIS);
  });

  it('names no state.json in the card', () => {
    const { container } = renderView();
    expect(container).not.toHaveTextContent('state.json');
    expect(
      screen.getByText('Pick a book to list its snapshots, take a fresh one, or roll back to an earlier snapshot.'),
    ).toBeInTheDocument();
  });
});
