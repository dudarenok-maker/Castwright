/* Pairs with docs/features/archive/32-audiobook-export.md.

   Covers the modal's job lifecycle: open, render both tabs, submit, and
   surface a 409 export_incomplete with the missing-chapter list. The
   modal is a pure view of the exports slice — the store-level
   exportPollMiddleware (not the modal) advances jobs — so progress
   assertions drive the slice directly via exportsActions.exportUpdated
   rather than polling a mocked api. The api module is still mocked at the
   test boundary for createBookExport / cancelBookExport / LAN URLs. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { configureStore, type Middleware } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { exportsSlice, exportsActions } from '../store/exports-slice';
import { createExportPollMiddleware } from '../store/exports-middleware';
import { accountSlice } from '../store/account-slice';
import { uiSlice } from '../store/ui-slice';
import { notificationsSlice, notificationsActions } from '../store/notifications-slice';
import type { BookExportJob } from '../lib/types';

/* qrcode resolves to a data: URL via a real toDataURL — keep it real, the
   modal's QR rendering is part of the contract. */

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api');
  return {
    ...actual,
    api: {
      createBookExport: vi.fn(),
      cancelBookExport: vi.fn(async () => undefined),
      getBookExport: vi.fn(),
      getExportLanUrls: vi.fn(async () => ({ urls: ['http://192.168.1.42:8080'], port: 8080 })),
      getUserSettings: vi.fn(async () => ({}) as unknown),
      putUserSettings: vi.fn(),
      /* Plan 79 — sync-folder Test button calls this. Default to "ok" so
         existing specs render without a probe banner; per-test override
         flips the resolved value when the failure branch needs covering. */
      testSyncFolderPath: vi.fn(async (_path: string) => ({ ok: true })),
      /* fs-52 — hydrates whisperAvailable for the Captions granularity gate. */
      getSidecarHealth: vi.fn(async () => ({
        status: 'reachable',
        url: '(mock)',
        whisperPackageInstalled: true,
      })),
    },
  };
});

import { ExportAudiobookModal } from './export-audiobook';
import { api, ExportIncompleteError } from '../lib/api';

const mockedApi = api as unknown as {
  createBookExport: ReturnType<typeof vi.fn>;
  cancelBookExport: ReturnType<typeof vi.fn>;
  getBookExport: ReturnType<typeof vi.fn>;
  getExportLanUrls: ReturnType<typeof vi.fn>;
  putUserSettings: ReturnType<typeof vi.fn>;
  testSyncFolderPath: ReturnType<typeof vi.fn>;
  getSidecarHealth: ReturnType<typeof vi.fn>;
};

function makeStore() {
  return configureStore({
    reducer: {
      exports: exportsSlice.reducer,
      account: accountSlice.reducer,
      ui: uiSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
  });
}

/* Seeds account.exportSyncFolder via preloadedState so the Voice-mode tests
   can drive canSubmit=true without a real PUT to /api/account/settings. */
function makeStoreWithSyncFolder(folder: string) {
  return configureStore({
    reducer: {
      exports: exportsSlice.reducer,
      account: accountSlice.reducer,
      ui: uiSlice.reducer,
    },
    preloadedState: {
      exports: exportsSlice.getInitialState(),
      account: {
        ...accountSlice.getInitialState(),
        exportSyncFolder: folder,
      },
      ui: uiSlice.getInitialState(),
    },
  });
}

function renderModal(overrides: Partial<React.ComponentProps<typeof ExportAudiobookModal>> = {}) {
  const props = {
    open: true,
    bookId: 'demo__sa__test',
    onClose: vi.fn(),
    ...overrides,
  };
  return render(
    <Provider store={makeStore()}>
      <ExportAudiobookModal {...props} />
    </Provider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ExportAudiobookModal', () => {
  it('is a labelled modal dialog named by its title (#5997)', () => {
    renderModal();
    const dialog = screen.getByRole('dialog', { name: 'Sideload to your phone or sync folder' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toBe(screen.getByTestId('export-audiobook-modal'));
  });

  it('renders both tabs and the LAN URL on the Download tab', async () => {
    renderModal();
    expect(screen.getByTestId('export-tab-download')).toBeInTheDocument();
    expect(screen.getByTestId('export-tab-sync-folder')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText(/192\.168\.1\.42:8080/)).toBeInTheDocument();
    });
  });

  it('switches to the Save to sync folder tab and renders the input', () => {
    renderModal();
    fireEvent.click(screen.getByTestId('export-tab-sync-folder'));
    expect(screen.getByTestId('sync-folder-input')).toBeInTheDocument();
  });

  it('starts a job on submit and renders progress as the store advances', async () => {
    /* The modal is a pure view of the exports slice — the store-level
       exportPollMiddleware (not the modal) advances the job. This drives
       that lifecycle by dispatching the updates the middleware would emit
       and asserts the modal re-renders from the store each step. */
    const started = makeJob({ id: 'exp_view', status: 'in_progress', progress: 0 });
    mockedApi.createBookExport.mockResolvedValue(started);

    const store = makeStore();
    render(
      <Provider store={store}>
        <ExportAudiobookModal open={true} bookId="demo__sa__test" onClose={vi.fn()} />
      </Provider>,
    );
    /* LAN URL hydrates async; the submit button only enables once it lands. */
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);

    /* exportStarted seeded the active job — the card renders immediately. */
    await waitFor(() => {
      expect(screen.getByTestId('export-active-job')).toBeInTheDocument();
    });
    expect(mockedApi.createBookExport).toHaveBeenCalledWith(
      'demo__sa__test',
      expect.objectContaining({ format: 'm4b', destination: 'download' }),
    );

    /* Simulate the middleware advancing the job to terminal. */
    act(() => {
      store.dispatch(
        exportsActions.exportUpdated(
          makeJob({
            id: 'exp_view',
            status: 'done',
            progress: 1,
            sizeBytes: 4096,
            downloadUrl: 'blob:demo',
          }),
        ),
      );
    });
    /* Await the re-render: waitFor can resolve in the window after the
       active-job commit but before its passive effects flush (react-redux's
       useSyncExternalStore only refreshes its snapshot reader there), so the
       store change above can land without a synchronous render (#5969). */
    expect(await screen.findByText(/done/i)).toBeInTheDocument();
  });

  /* #5971 — Cancel used to share the primary slot with Submit, so the click a
     user aimed at Cancel could land on Submit the instant the job finished and
     start a new export. Cancel now has its own element; the primary slot stays
     a disabled Submit for the whole run. */
  it('keeps Cancel and Submit as distinct elements while a job runs (#5971)', async () => {
    const started = makeJob({ id: 'exp_split', status: 'in_progress', progress: 0 });
    mockedApi.createBookExport.mockResolvedValue(started);
    const store = makeStore();
    render(
      <Provider store={store}>
        <ExportAudiobookModal open={true} bookId="demo__sa__test" onClose={vi.fn()} />
      </Provider>,
    );
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    /* Cancel's slot exists from the first render, hidden and disabled. */
    expect(screen.getByTestId('export-cancel')).toBeDisabled();
    fireEvent.click(submit);

    await waitFor(() => expect(screen.getByTestId('export-cancel')).toBeEnabled());
    const cancel = screen.getByTestId('export-cancel');
    const runningSubmit = screen.getByTestId('export-submit') as HTMLButtonElement;
    expect(cancel).not.toBe(runningSubmit);
    expect(runningSubmit).toBeDisabled();
    expect(runningSubmit).toHaveTextContent('Exporting…');

    act(() => {
      store.dispatch(
        exportsActions.exportUpdated(
          makeJob({ id: 'exp_split', status: 'done', progress: 1, downloadUrl: 'blob:demo' }),
        ),
      );
    });
    /* Cancel keeps its box (so nothing reflows under the cursor) but is
       hidden, disabled and never re-labelled into Submit. The layout itself
       is pinned by e2e/exports-cancel-position.spec.ts (jsdom has none). */
    await waitFor(() => expect(cancel).toBeDisabled());
    expect(screen.getByTestId('export-cancel')).toBe(cancel);
    expect(cancel).toHaveClass('invisible');
    expect(cancel).toHaveAttribute('aria-hidden', 'true');
    expect(cancel).toHaveTextContent('Cancel');
    expect(mockedApi.createBookExport).toHaveBeenCalledTimes(1);
  });

  it('switches the export format to MP3.ZIP and submits with that format', async () => {
    mockedApi.createBookExport.mockResolvedValue(makeJob({ status: 'in_progress', progress: 0 }));

    renderModal();
    /* Default should be M4B — verify the toggle reflects that before clicking. */
    expect(screen.getByTestId('export-format-m4b')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('export-format-mp3-zip'));

    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);

    await waitFor(() => {
      expect(mockedApi.createBookExport).toHaveBeenCalledWith(
        'demo__sa__test',
        expect.objectContaining({ format: 'mp3-zip', destination: 'download' }),
      );
    });
  });

  it('shows the missing-chapter banner on 409 export_incomplete', async () => {
    mockedApi.createBookExport.mockRejectedValue(
      new ExportIncompleteError(['02-chapter-two', '07-epilogue']),
    );
    renderModal();
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);
    await waitFor(() => {
      expect(screen.getByTestId('export-missing-banner')).toBeInTheDocument();
    });
    expect(screen.getByText('02-chapter-two')).toBeInTheDocument();
    expect(screen.getByText('07-epilogue')).toBeInTheDocument();
  });

  /* #3507 — an all-no-text book: the 409 names only chapters generation
     skipped as having no narratable text, so "generate those chapters" would
     send the user to rows with no Regenerate. */
  describe('missing banner for no-text chapters', () => {
    async function submitWith(missing: string[], noTextChapterIds: number[]) {
      mockedApi.createBookExport.mockRejectedValue(new ExportIncompleteError(missing));
      render(
        <Provider store={makeStore()}>
          <ExportAudiobookModal
            open={true}
            bookId="demo__sa__test"
            noTextChapterIds={noTextChapterIds}
            onClose={vi.fn()}
          />
        </Provider>,
      );
      const submit = await waitFor(() => {
        const btn = screen.getByTestId('export-submit');
        if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
        return btn;
      });
      fireEvent.click(submit);
      return screen.findByTestId('export-missing-banner');
    }

    it('says there is no narratable text when every named chapter is a skipped no-text chapter', async () => {
      const banner = await submitWith(['01-chapter-1', '02-chapter-2'], [1, 2, 3]);
      expect(banner).toHaveTextContent('No narratable text to export.');
      expect(banner).not.toHaveTextContent('Generate those chapters');
      expect(banner).not.toHaveTextContent('still need audio');
    });

    it('keeps the generate copy when any named chapter is not a no-text chapter', async () => {
      const banner = await submitWith(['01-chapter-1', '02-chapter-2'], [1]);
      expect(banner).toHaveTextContent('Some chapters still need audio.');
      expect(banner).toHaveTextContent('Generate those chapters');
    });
  });

  it('cancels a running export and returns the modal to the picker', async () => {
    mockedApi.createBookExport.mockResolvedValue(
      makeJob({ id: 'exp_run', status: 'in_progress', progress: 0 }),
    );

    renderModal();
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);

    /* Cancel is always mounted; wait for the EXPORTING state to enable it. */
    await waitFor(() => expect(screen.getByTestId('export-cancel')).toBeEnabled());
    const cancelBtn = screen.getByTestId('export-cancel');
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(mockedApi.cancelBookExport).toHaveBeenCalledWith('demo__sa__test', 'exp_run');
    });
    /* Picker reappears (submit returns), active-job card is gone. */
    await waitFor(() => {
      expect(screen.queryByTestId('export-active-job')).toBeNull();
      expect(screen.getByTestId('export-submit')).toBeInTheDocument();
    });
  });

  /* #2303 — a cancelled export stays queued as `cancelling` until the server
     says the work has stopped. The store carries the real poll middleware, so
     these drive the whole click → poll → terminal path. */
  describe('cancel keeps the job queued until the server reports it stopped (#2303)', () => {
    /* The poll starts the moment the job is queued, 20ms before the test can
       click Cancel on a loaded box. A poll that read the scripted answer first
       would end the job (and toast) before the click, so every poll read waits
       on this gate; `cancelRunning` opens it once the click-time read has been issued. */
    let openPollGate: () => void = () => {};

    function makePollingStore() {
      const pollGate = new Promise<void>((resolve) => (openPollGate = resolve));
      const pushedToasts: string[] = [];
      /* Counts pushes: the toast's dedupeKey would hide a second one in state. */
      const recordToasts: Middleware = () => (next) => (action) => {
        if (notificationsActions.pushToast.match(action)) pushedToasts.push(action.payload.message);
        return next(action);
      };
      const store = configureStore({
        reducer: {
          exports: exportsSlice.reducer,
          account: accountSlice.reducer,
          ui: uiSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        middleware: (gd) =>
          gd().concat(
            recordToasts,
            createExportPollMiddleware({
              intervalMs: 20,
              getExport: async (bookId, exportId) => {
                await pollGate;
                return api.getBookExport(bookId, exportId);
              },
            }),
          ),
      });
      return { store, pushedToasts };
    }
    type PollingStore = ReturnType<typeof makePollingStore>['store'];

    const queuedJob = (store: PollingStore) =>
      (store.getState().exports.byBookId['demo__sa__test'] ?? []).find((j) => j.id === 'exp_run');
    const runJob = (overrides: Partial<BookExportJob>) => makeJob({ id: 'exp_run', ...overrides });
    /* Several poll intervals, for asserting that something does NOT happen. */
    const severalPolls = () => act(() => new Promise<void>((r) => setTimeout(r, 120)));

    async function cancelRunning(store: PollingStore) {
      mockedApi.createBookExport.mockResolvedValue(runJob({ status: 'in_progress', progress: 0 }));
      const view = render(
        <Provider store={store}>
          <ExportAudiobookModal open={true} bookId="demo__sa__test" onClose={vi.fn()} />
        </Provider>,
      );
      const submit = await waitFor(() => {
        const btn = screen.getByTestId('export-submit');
        if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
        return btn;
      });
      fireEvent.click(submit);
      await waitFor(() => expect(screen.getByTestId('export-cancel')).toBeEnabled());
      fireEvent.click(screen.getByTestId('export-cancel'));
      await waitFor(() => {
        expect(screen.queryByTestId('export-active-job')).toBeNull();
        expect(screen.getByTestId('export-submit')).toBeInTheDocument();
      });
      /* The click-time read is the first getBookExport call (poll reads are gated). */
      await waitFor(() => expect(mockedApi.getBookExport).toHaveBeenCalled());
      openPollGate();
      return view;
    }

    it('keeps the job as cancelling, then removes it once the poll reports cancelled', async () => {
      let served = runJob({ status: 'cancelling' });
      mockedApi.getBookExport.mockImplementation(async () => served);
      const { store, pushedToasts } = makePollingStore();
      await cancelRunning(store);

      await waitFor(() => expect(queuedJob(store)?.status).toBe('cancelling'));
      await severalPolls();
      expect(queuedJob(store)?.status).toBe('cancelling');

      served = runJob({ status: 'cancelled' });
      await waitFor(() => expect(queuedJob(store)).toBeUndefined());
      expect(pushedToasts).toEqual([]);
    });

    /* A sync-folder copy cannot be stopped: the job stays `cancelling` until it
       ends, and `syncPath` says whether the files landed (#4228). */
    it('pushes the sync-folder toast exactly once, even with the modal gone', async () => {
      let served = runJob({ status: 'cancelling', syncPath: null, syncCopyInFlight: true });
      mockedApi.getBookExport.mockImplementation(async () => served);
      const { store, pushedToasts } = makePollingStore();
      const view = await cancelRunning(store);
      await waitFor(() => expect(queuedJob(store)?.status).toBe('cancelling'));
      view.unmount();
      expect(pushedToasts).toEqual([]);

      served = runJob({ status: 'cancelled', syncPath: '/sync/A/Book' });
      await waitFor(() => expect(queuedJob(store)).toBeUndefined());
      await severalPolls();
      expect(pushedToasts).toEqual([
        'Export cancelled, but its files were already copied to your sync folder (/sync/A/Book).',
      ]);
    });

    it('removes and toasts a job that already reads cancelled on the first read', async () => {
      mockedApi.getBookExport.mockResolvedValue(
        runJob({ status: 'cancelled', syncPath: '/sync/A/Book' }),
      );
      const { store, pushedToasts } = makePollingStore();
      await cancelRunning(store);
      await waitFor(() => expect(queuedJob(store)).toBeUndefined());
      await severalPolls();
      expect(pushedToasts).toHaveLength(1);
      expect(pushedToasts[0]).toContain('/sync/A/Book');
    });

    it('does not bring back a job the poll removed while the click-time read was pending', async () => {
      let answerClickRead: (job: BookExportJob) => void = () => {};
      mockedApi.getBookExport
        .mockImplementationOnce(
          () => new Promise<BookExportJob>((resolve) => (answerClickRead = resolve)),
        )
        .mockResolvedValue(runJob({ status: 'cancelled' }));
      const { store } = makePollingStore();
      await cancelRunning(store);
      await waitFor(() => expect(queuedJob(store)).toBeUndefined());

      await act(async () => answerClickRead(runJob({ status: 'cancelling' })));
      expect(queuedJob(store)).toBeUndefined();
    });

    it.each(['done', 'failed'] as const)(
      'keeps a job that ends %s after the click, with no cancel toast',
      async (outcome) => {
        mockedApi.getBookExport.mockResolvedValue(
          runJob({ status: outcome, syncPath: '/sync/A/Book' }),
        );
        const { store, pushedToasts } = makePollingStore();
        await cancelRunning(store);
        await waitFor(() => expect(queuedJob(store)?.status).toBe(outcome));
        await severalPolls();
        expect(queuedJob(store)?.status).toBe(outcome);
        expect(pushedToasts).toEqual([]);
      },
    );

    it('returns to the picker and keeps the job queued when the cancel and the reads fail', async () => {
      mockedApi.cancelBookExport.mockRejectedValueOnce(new Error('offline'));
      mockedApi.getBookExport.mockRejectedValue(new Error('offline'));
      const { store, pushedToasts } = makePollingStore();
      await cancelRunning(store);
      await severalPolls();
      expect(queuedJob(store)?.status).toBe('in_progress');
      expect(pushedToasts).toEqual([]);
    });
  });

  it('retries from FAILED by re-POSTing the same format/destination', async () => {
    /* First create resolves with a job the (now store-level) middleware
       would drive to failed; second create (from Retry) resolves with a
       fresh in_progress job. The modal only reads the slice, so we
       simulate the middleware writing the failed status via exportUpdated. */
    mockedApi.createBookExport
      .mockResolvedValueOnce(makeJob({ id: 'exp_fail', status: 'in_progress', progress: 0 }))
      .mockResolvedValueOnce(makeJob({ id: 'exp_retry', status: 'in_progress', progress: 0 }));

    const store = makeStore();
    render(
      <Provider store={store}>
        <ExportAudiobookModal open={true} bookId="demo__sa__test" onClose={vi.fn()} />
      </Provider>,
    );
    /* MP3.ZIP so the retried submit can be checked for format propagation. */
    fireEvent.click(screen.getByTestId('export-format-mp3-zip'));
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);

    /* Wait for the active-job card, then drive the job to FAILED through
       the store as the middleware would. */
    await screen.findByTestId('export-active-job');
    act(() => {
      store.dispatch(
        exportsActions.exportUpdated(
          makeJob({
            id: 'exp_fail',
            status: 'failed',
            errorReason: 'ffmpeg crashed',
            progress: 0.4,
          }),
        ),
      );
    });

    /* FAILED surfaces the Retry button. */
    const retryBtn = await screen.findByTestId('export-retry');
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(mockedApi.createBookExport).toHaveBeenCalledTimes(2);
    });
    /* Both calls used the same shape — mp3-zip + download. */
    expect(mockedApi.createBookExport).toHaveBeenNthCalledWith(2, 'demo__sa__test', {
      format: 'mp3-zip',
      destination: 'download',
    });
    /* Picker did NOT reappear — active-job card stays rendered against
       the new job. */
    await waitFor(() => {
      expect(screen.getByTestId('export-active-job')).toBeInTheDocument();
    });
  });
});

/* #6068 — the job row's own Retry and Remove are wired in the modal. */
describe('ExportAudiobookModal — job row Retry and Remove (#6068)', () => {
  async function renderFailedJob(
    opts: { retryJob?: boolean; failed?: Partial<BookExportJob> } = {},
  ) {
    mockedApi.createBookExport.mockResolvedValueOnce(
      makeJob({ id: 'exp_fail', status: 'in_progress', progress: 0 }),
    );
    if (opts.retryJob) {
      mockedApi.createBookExport.mockResolvedValueOnce(
        makeJob({ id: 'exp_retry', status: 'in_progress', progress: 0 }),
      );
    }
    const store = makeStore();
    render(
      <Provider store={store}>
        <ExportAudiobookModal open={true} bookId="demo__sa__test" onClose={vi.fn()} />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('export-format-mp3-zip'));
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);
    await screen.findByTestId('export-active-job');
    act(() => {
      store.dispatch(
        exportsActions.exportUpdated(
          makeJob({
            id: 'exp_fail',
            status: 'failed',
            errorReason: 'ffmpeg crashed',
            progress: 0.4,
            ...opts.failed,
          }),
        ),
      );
    });
    await screen.findByTestId('export-retry');
    return store;
  }

  it('(a) the row Retry on a failed job re-submits the same format and destination', async () => {
    const store = await renderFailedJob({ retryJob: true });
    const row = screen.getByTestId('export-active-job');
    fireEvent.click(within(row).getByTitle('Retry'));
    await waitFor(() => expect(mockedApi.createBookExport).toHaveBeenCalledTimes(2));
    expect(mockedApi.createBookExport).toHaveBeenNthCalledWith(2, 'demo__sa__test', {
      format: 'mp3-zip',
      destination: 'download',
    });
    /* The modal follows the new job: its row is shown, not the picker. */
    await waitFor(() => {
      expect(screen.getByTestId('export-active-job')).toBeInTheDocument();
      expect(screen.getByTestId('export-submit')).toHaveTextContent('Exporting');
    });
    const state = JSON.stringify(store.getState().exports);
    expect(state).toContain('exp_retry');
    expect(state).not.toContain('exp_fail');
  });

  it('(e) Retry re-submits the failed job’s own format, not the picker’s live one', async () => {
    await renderFailedJob({ retryJob: true });
    /* The picker pills stay clickable while the job row shows. */
    fireEvent.click(screen.getByTestId('export-format-m4b'));
    const row = screen.getByTestId('export-active-job');
    fireEvent.click(within(row).getByTitle('Retry'));
    await waitFor(() => expect(mockedApi.createBookExport).toHaveBeenCalledTimes(2));
    expect(mockedApi.createBookExport).toHaveBeenNthCalledWith(2, 'demo__sa__test', {
      format: 'mp3-zip',
      destination: 'download',
    });
  });

  it('(f) the footer Retry re-submits the failed job’s own format too', async () => {
    await renderFailedJob({ retryJob: true });
    fireEvent.click(screen.getByTestId('export-format-m4b'));
    fireEvent.click(screen.getByTestId('export-retry'));
    await waitFor(() => expect(mockedApi.createBookExport).toHaveBeenCalledTimes(2));
    expect(mockedApi.createBookExport).toHaveBeenNthCalledWith(2, 'demo__sa__test', {
      format: 'mp3-zip',
      destination: 'download',
    });
  });

  it('(g) Retry re-submits a failed captions job’s own caption fields and destination', async () => {
    await renderFailedJob({
      retryJob: true,
      failed: {
        format: 'captions',
        destination: 'sync-folder',
        captionFileFormat: 'vtt',
        captionGranularity: 'sentence',
        captionScope: 'per-chapter',
      },
    });
    const row = screen.getByTestId('export-active-job');
    fireEvent.click(within(row).getByTitle('Retry'));
    await waitFor(() => expect(mockedApi.createBookExport).toHaveBeenCalledTimes(2));
    expect(mockedApi.createBookExport).toHaveBeenNthCalledWith(2, 'demo__sa__test', {
      format: 'captions',
      destination: 'sync-folder',
      captionFileFormat: 'vtt',
      captionGranularity: 'sentence',
      captionScope: 'per-chapter',
    });
  });

  it('(b) the row Remove dismisses the job from the slice and the picker comes back', async () => {
    const store = await renderFailedJob();
    const row = screen.getByTestId('export-active-job');
    fireEvent.click(within(row).getByTitle('Remove'));
    await waitFor(() => expect(screen.queryByTestId('export-active-job')).toBeNull());
    expect(JSON.stringify(store.getState().exports)).not.toContain('exp_fail');
    expect(screen.getByTestId('export-submit')).toBeInTheDocument();
  });

  it('(c) Retry and Remove are enabled on the modal row, not greyed out', async () => {
    await renderFailedJob();
    const row = screen.getByTestId('export-active-job');
    expect(within(row).getByTitle('Retry')).toBeEnabled();
    expect(within(row).getByTitle('Remove')).toBeEnabled();
  });

  it('(d) a running job’s row has no Remove (it would hide the build, not stop it)', async () => {
    mockedApi.createBookExport.mockResolvedValueOnce(
      makeJob({ id: 'exp_run', status: 'in_progress', progress: 0.2 }),
    );
    render(
      <Provider store={makeStore()}>
        <ExportAudiobookModal open={true} bookId="demo__sa__test" onClose={vi.fn()} />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('export-format-mp3-zip'));
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);
    const row = await screen.findByTestId('export-active-job');
    expect(within(row).queryByTitle(/Remove/)).toBeNull();
  });
});

/* Plan 33 — Voice tile opens the modal in Voice mode: format radio
   hidden, destination tab strip hidden, Voice body in place of the
   SyncFolderTab, submit forces { format: 'm4b', destination: 'sync-folder' }.
   When no sync folder is configured the submit stays disabled (the
   existing canSubmit path reused as the empty-sync-folder error path);
   typing + saving a folder unlocks submission. */
describe('ExportAudiobookModal — Voice mode (prefill.appHint === "voice")', () => {
  it('hides the destination tab strip and format toggle', () => {
    renderModal({ prefill: { format: 'm4b', destination: 'sync-folder', appHint: 'voice' } });
    expect(screen.queryByTestId('export-tab-download')).toBeNull();
    expect(screen.queryByTestId('export-tab-sync-folder')).toBeNull();
    expect(screen.queryByTestId('export-format-m4b')).toBeNull();
    expect(screen.queryByTestId('export-format-mp3-zip')).toBeNull();
    expect(screen.getByTestId('export-voice-body')).toBeInTheDocument();
  });

  it('renames the submit button to "Export to Voice library"', async () => {
    render(
      <Provider store={makeStoreWithSyncFolder('C:\\Users\\me\\OneDrive\\Audiobooks')}>
        <ExportAudiobookModal
          open={true}
          bookId="demo__sa__test"
          prefill={{ format: 'm4b', destination: 'sync-folder', appHint: 'voice' }}
          onClose={vi.fn()}
        />
      </Provider>,
    );
    const submit = screen.getByTestId('export-submit');
    expect(submit).toHaveTextContent('Export to Voice library');
  });

  it('keeps the submit button disabled until a sync folder is configured', async () => {
    /* Mirrors the existing empty-sync-folder error path — submit is
       gated by canSubmit, which requires a non-empty exportSyncFolder
       for the sync-folder destination. Voice exports forced to
       sync-folder inherit that gate without a new banner. */
    renderModal({ prefill: { format: 'm4b', destination: 'sync-folder', appHint: 'voice' } });
    const submit = screen.getByTestId('export-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
  });

  it('submits with { format: "m4b", destination: "sync-folder" } regardless of any prior state', async () => {
    mockedApi.createBookExport.mockResolvedValue(makeJob({ status: 'in_progress', progress: 0 }));

    render(
      <Provider store={makeStoreWithSyncFolder('C:\\Users\\me\\OneDrive\\Audiobooks')}>
        <ExportAudiobookModal
          open={true}
          bookId="demo__sa__test"
          prefill={{ format: 'm4b', destination: 'sync-folder', appHint: 'voice' }}
          onClose={vi.fn()}
        />
      </Provider>,
    );
    const submit = screen.getByTestId('export-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => {
      expect(mockedApi.createBookExport).toHaveBeenCalledWith(
        'demo__sa__test',
        expect.objectContaining({ format: 'm4b', destination: 'sync-folder' }),
      );
    });
  });

  it('still renders the full toggle surface when prefill is undefined (regression guard)', async () => {
    /* Make sure the appHint branch hasn't accidentally collapsed the
       generic flow's UX. The header "Export audiobook" pill in the
       Listen view opens the modal with no prefill — those callers must
       still see both tab strip pills and both format toggles. */
    renderModal();
    expect(screen.getByTestId('export-tab-download')).toBeInTheDocument();
    expect(screen.getByTestId('export-tab-sync-folder')).toBeInTheDocument();
    expect(screen.getByTestId('export-format-m4b')).toBeInTheDocument();
    expect(screen.getByTestId('export-format-mp3-zip')).toBeInTheDocument();
    expect(screen.queryByTestId('export-voice-body')).toBeNull();
  });
});

describe('ExportAudiobookModal — Audiobookshelf format toggle (fs-54)', () => {
  it('shows an MP3 folder / M4B toggle', () => {
    renderModal({
      prefill: { format: 'mp3-folder', destination: 'sync-folder', appHint: 'audiobookshelf' },
    });
    expect(screen.getByTestId('export-tile-body-audiobookshelf')).toBeInTheDocument();
    expect(screen.getByTestId('export-tile-format-mp3-folder')).toBeInTheDocument();
    expect(screen.getByTestId('export-tile-format-m4b')).toBeInTheDocument();
  });

  it('switches the submitted format to m4b when the toggle is clicked', async () => {
    mockedApi.createBookExport.mockResolvedValue(makeJob({ status: 'in_progress', progress: 0 }));

    render(
      <Provider store={makeStoreWithSyncFolder('C:\\Users\\me\\OneDrive\\Audiobooks')}>
        <ExportAudiobookModal
          open={true}
          bookId="demo__sa__test"
          prefill={{ format: 'mp3-folder', destination: 'sync-folder', appHint: 'audiobookshelf' }}
          onClose={vi.fn()}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('export-tile-format-m4b'));
    fireEvent.click(screen.getByTestId('export-submit'));
    await waitFor(() => {
      expect(mockedApi.createBookExport).toHaveBeenCalledWith(
        'demo__sa__test',
        expect.objectContaining({ format: 'm4b', destination: 'sync-folder' }),
      );
    });
  });

  it('does not show the format toggle on a tile without formatOptions (e.g. Voice)', () => {
    renderModal({ prefill: { format: 'm4b', destination: 'sync-folder', appHint: 'voice' } });
    expect(screen.queryByTestId('export-tile-format-toggle')).toBeNull();
  });

  it('does not revert the format toggle when saving the sync folder path (fs-54)', async () => {
    mockedApi.putUserSettings.mockResolvedValue({
      exportSyncFolder: 'C:\\Users\\me\\OneDrive\\Audiobooks',
    } as never);
    mockedApi.createBookExport.mockResolvedValue(makeJob({ status: 'in_progress', progress: 0 }));

    render(
      <Provider store={makeStore()}>
        <ExportAudiobookModal
          open={true}
          bookId="demo__sa__test"
          prefill={{ format: 'mp3-folder', destination: 'sync-folder', appHint: 'audiobookshelf' }}
          onClose={vi.fn()}
        />
      </Provider>,
    );

    fireEvent.click(screen.getByTestId('export-tile-format-m4b'));

    const input = screen.getByTestId('sync-folder-input');
    fireEvent.change(input, { target: { value: 'C:\\Users\\me\\OneDrive\\Audiobooks' } });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(mockedApi.putUserSettings).toHaveBeenCalledWith({
        exportSyncFolder: 'C:\\Users\\me\\OneDrive\\Audiobooks',
      });
    });

    fireEvent.click(screen.getByTestId('export-submit'));
    await waitFor(() => {
      expect(mockedApi.createBookExport).toHaveBeenCalledWith(
        'demo__sa__test',
        expect.objectContaining({ format: 'm4b', destination: 'sync-folder' }),
      );
    });
  });
});

/* Plan 79 — sync-folder UX hardening. Before this round the user had to
   spot a small "Save folder" button before the submit gate would unlock,
   the most common failure mode for Voice → Google Drive (folder typed,
   never saved, modal reopens empty). The blur autosave + visible error
   banner + Test probe close that loop. */
describe('ExportAudiobookModal — sync-folder UX (plan 79)', () => {
  it('auto-saves on input blur-sm when the draft differs from the saved value', async () => {
    mockedApi.putUserSettings.mockResolvedValue({
      exportSyncFolder: 'G:\\My Drive\\Audiobooks',
    } as never);
    renderModal({ prefill: { format: 'm4b', destination: 'sync-folder', appHint: 'voice' } });
    const input = screen.getByTestId('sync-folder-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'G:\\My Drive\\Audiobooks' } });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(mockedApi.putUserSettings).toHaveBeenCalledWith({
        exportSyncFolder: 'G:\\My Drive\\Audiobooks',
      });
    });
  });

  it('does NOT auto-save on blur-sm when the draft equals the saved value', () => {
    renderModal({ prefill: { format: 'm4b', destination: 'sync-folder', appHint: 'voice' } });
    /* Voice body opens with an empty draft (no saved folder yet); blurring
       without typing anything must NOT fire a PUT. */
    const input = screen.getByTestId('sync-folder-input');
    fireEvent.blur(input);
    expect(mockedApi.putUserSettings).not.toHaveBeenCalled();
  });

  it('renders the "Test" probe button and shows ✓ on a successful probe', async () => {
    mockedApi.testSyncFolderPath.mockResolvedValueOnce({ ok: true });
    render(
      <Provider store={makeStoreWithSyncFolder('G:\\My Drive\\Audiobooks')}>
        <ExportAudiobookModal
          open={true}
          bookId="demo__sa__test"
          prefill={{ format: 'm4b', destination: 'sync-folder', appHint: 'voice' }}
          onClose={vi.fn()}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('sync-folder-test'));
    await waitFor(() => {
      expect(mockedApi.testSyncFolderPath).toHaveBeenCalledWith('G:\\My Drive\\Audiobooks');
      expect(screen.getByTestId('sync-folder-probe-ok')).toBeInTheDocument();
    });
  });

  it('shows ✗ with the failure code when the probe returns ok=false', async () => {
    mockedApi.testSyncFolderPath.mockResolvedValueOnce({
      ok: false,
      code: 'EACCES',
      message: 'permission denied',
    });
    render(
      <Provider store={makeStoreWithSyncFolder('G:\\My Drive\\Audiobooks')}>
        <ExportAudiobookModal
          open={true}
          bookId="demo__sa__test"
          prefill={{ format: 'm4b', destination: 'sync-folder', appHint: 'voice' }}
          onClose={vi.fn()}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('sync-folder-test'));
    const fail = await screen.findByTestId('sync-folder-probe-fail');
    expect(fail.textContent).toMatch(/EACCES/);
    expect(fail.textContent).toMatch(/permission denied/);
  });

  it('disables the Test button when the input is empty', () => {
    renderModal({ prefill: { format: 'm4b', destination: 'sync-folder', appHint: 'voice' } });
    const test = screen.getByTestId('sync-folder-test') as HTMLButtonElement;
    expect(test.disabled).toBe(true);
  });

  it('surfaces a save error as a red banner when saveAccountSettings rejects', async () => {
    /* Seed account.error directly via preloadedState — the most reliable
       way to assert the banner renders when the slice carries an error,
       independent of whatever thunk lifecycle wrote it. */
    const store = configureStore({
      reducer: {
        exports: exportsSlice.reducer,
        account: accountSlice.reducer,
        ui: uiSlice.reducer,
      },
      preloadedState: {
        exports: exportsSlice.getInitialState(),
        account: {
          ...accountSlice.getInitialState(),
          exportSyncFolder: 'G:\\My Drive\\Audiobooks',
          error: 'EACCES: permission denied (server)',
        },
        ui: uiSlice.getInitialState(),
      },
    });
    render(
      <Provider store={store}>
        <ExportAudiobookModal
          open={true}
          bookId="demo__sa__test"
          prefill={{ format: 'm4b', destination: 'sync-folder', appHint: 'voice' }}
          onClose={vi.fn()}
        />
      </Provider>,
    );
    const banner = screen.getByTestId('sync-folder-save-error');
    expect(banner.textContent).toMatch(/EACCES/);
    expect(banner.textContent).toMatch(/permission denied/);
  });
});

/* Plan 72 — AAC/M4A and Opus toggles. The picker exposes the codec-zip
   variants alongside MP3.ZIP + M4B; clicking through dispatches the
   matching `format` discriminator on createBookExport. The server-side
   gate (chapter audio must match the export codec) lives in the export
   route + builder and surfaces via the same missing-chapter banner the
   MP3.ZIP path already handles. */
describe('ExportAudiobookModal — AAC/Opus format picker (plan 72)', () => {
  it('renders all four format toggle buttons in the generic picker', () => {
    renderModal();
    expect(screen.getByTestId('export-format-m4b')).toBeInTheDocument();
    expect(screen.getByTestId('export-format-mp3-zip')).toBeInTheDocument();
    expect(screen.getByTestId('export-format-aac-m4a-zip')).toBeInTheDocument();
    expect(screen.getByTestId('export-format-opus-ogg-zip')).toBeInTheDocument();
  });

  it('submits with format=aac-m4a-zip when the AAC toggle is selected', async () => {
    mockedApi.createBookExport.mockResolvedValue(makeJob({ status: 'in_progress', progress: 0 }));

    renderModal();
    fireEvent.click(screen.getByTestId('export-format-aac-m4a-zip'));
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);

    await waitFor(() => {
      expect(mockedApi.createBookExport).toHaveBeenCalledWith(
        'demo__sa__test',
        expect.objectContaining({ format: 'aac-m4a-zip', destination: 'download' }),
      );
    });
  });

  it('submits with format=opus-ogg-zip when the Opus toggle is selected', async () => {
    mockedApi.createBookExport.mockResolvedValue(makeJob({ status: 'in_progress', progress: 0 }));

    renderModal();
    fireEvent.click(screen.getByTestId('export-format-opus-ogg-zip'));
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);

    await waitFor(() => {
      expect(mockedApi.createBookExport).toHaveBeenCalledWith(
        'demo__sa__test',
        expect.objectContaining({ format: 'opus-ogg-zip', destination: 'download' }),
      );
    });
  });
});

/* fs-52 — Captions format: file-format (srt/vtt), granularity
   (line/sentence/word), and scope (whole-book/per-chapter) toggles.
   Word granularity is gated behind the sidecar's Whisper package via
   `api.getSidecarHealth().whisperPackageInstalled`. */
describe('ExportAudiobookModal — Captions (fs-52)', () => {
  beforeEach(() => {
    mockedApi.createBookExport.mockReset();
  });

  it('shows a Captions format option and its sub-controls when selected', async () => {
    renderModal();
    fireEvent.click(screen.getByTestId('export-format-captions'));
    expect(screen.getByTestId('captions-file-format-srt')).toBeInTheDocument();
    expect(screen.getByTestId('captions-granularity-sentence')).toBeInTheDocument();
    expect(screen.getByTestId('captions-scope-whole-book')).toBeInTheDocument();
  });

  it('submits the selected caption sub-fields on the export request', async () => {
    mockedApi.createBookExport.mockResolvedValue({
      id: 'exp_1',
      bookId: 'demo__sa__test',
      format: 'captions',
      captionFileFormat: 'vtt',
      captionGranularity: 'word',
      captionScope: 'per-chapter',
      destination: 'download',
      status: 'in_progress',
      filename: 'book.word.vtt.zip',
      sizeBytes: null,
      progress: 0,
      downloadUrl: null,
      syncPath: null,
      errorReason: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    } as BookExportJob);

    renderModal();
    fireEvent.click(screen.getByTestId('export-format-captions'));
    fireEvent.click(screen.getByTestId('captions-file-format-vtt'));
    fireEvent.click(screen.getByTestId('captions-granularity-word'));
    fireEvent.click(screen.getByTestId('captions-scope-per-chapter'));
    /* Submit stays disabled until the LAN URL hydration effect resolves
       (matches every other submit test in this file). */
    const submit = await waitFor(() => {
      const btn = screen.getByTestId('export-submit');
      if ((btn as HTMLButtonElement).disabled) throw new Error('still disabled');
      return btn;
    });
    fireEvent.click(submit);

    await waitFor(() => expect(mockedApi.createBookExport).toHaveBeenCalled());
    expect(mockedApi.createBookExport).toHaveBeenCalledWith(
      'demo__sa__test',
      expect.objectContaining({
        format: 'captions',
        captionFileFormat: 'vtt',
        captionGranularity: 'word',
        captionScope: 'per-chapter',
      }),
    );
  });

  it('disables the Word granularity option when whisperPackageInstalled is false', async () => {
    mockedApi.getSidecarHealth.mockResolvedValue({
      status: 'reachable',
      url: '(mock)',
      whisperPackageInstalled: false,
    });
    renderModal();
    fireEvent.click(screen.getByTestId('export-format-captions'));
    await waitFor(() => expect(screen.getByTestId('captions-granularity-word')).toBeDisabled());
  });

  /* fs-52 final-review fix — stale-selection hardening. Word is selected
     while Whisper is available; a later re-probe (on modal reopen) then
     reports it's no longer available. The already-selected 'word' value
     must not silently persist (it would let the user submit a
     granularity the server 400s on) — it should reset to the 'sentence'
     default the moment availability flips false. */
  it('resets an already-selected Word granularity to Sentence when a re-probe reports Whisper unavailable', async () => {
    /* Explicit starting state — `mockResolvedValue` (not `...Once`) on
       getSidecarHealth is sticky across tests in this file (the outer
       `beforeEach` only calls `vi.clearAllMocks()`, which clears call
       history but not implementations), so a prior test in this describe
       block leaving it resolved to `false` would otherwise leak in here. */
    mockedApi.getSidecarHealth.mockResolvedValue({
      status: 'reachable',
      url: '(mock)',
      whisperPackageInstalled: true,
    });
    const store = makeStore();
    const onClose = vi.fn();
    const { rerender } = render(
      <Provider store={store}>
        <ExportAudiobookModal open bookId="demo__sa__test" onClose={onClose} />
      </Provider>,
    );

    fireEvent.click(screen.getByTestId('export-format-captions'));
    await waitFor(() => expect(screen.getByTestId('captions-granularity-word')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('captions-granularity-word'));
    await waitFor(() =>
      expect(screen.getByTestId('captions-granularity-word').className).toContain('bg-white'),
    );

    /* Close, flip the probe result, reopen — the whisperAvailable effect
       only re-fires on the open false→true transition. */
    mockedApi.getSidecarHealth.mockResolvedValue({
      status: 'reachable',
      url: '(mock)',
      whisperPackageInstalled: false,
    });
    rerender(
      <Provider store={store}>
        <ExportAudiobookModal open={false} bookId="demo__sa__test" onClose={onClose} />
      </Provider>,
    );
    rerender(
      <Provider store={store}>
        <ExportAudiobookModal open bookId="demo__sa__test" onClose={onClose} />
      </Provider>,
    );

    fireEvent.click(screen.getByTestId('export-format-captions'));
    /* Word-disabled and the Sentence-selected reset land in the same commit
       (export-audiobook.tsx sets whisperAvailable and resets
       captionGranularity together in one state update), so one waitFor
       covering both is enough — no need for a second, separate wait. */
    await waitFor(() => {
      expect(screen.getByTestId('captions-granularity-word')).toBeDisabled();
      expect(screen.getByTestId('captions-granularity-sentence').className).toContain('bg-white');
    });
    expect(screen.getByTestId('captions-granularity-word').className).not.toContain('bg-white');
  });
});

function makeJob(overrides: Partial<BookExportJob> = {}): BookExportJob {
  return {
    id: 'exp_test_1',
    bookId: 'demo__sa__test',
    format: 'mp3-zip',
    destination: 'download',
    status: 'in_progress',
    filename: 'demo.zip',
    sizeBytes: null,
    progress: 0,
    downloadUrl: null,
    syncPath: null,
    errorReason: null,
    createdAt: '2025-01-01T00:00:00Z',
    completedAt: null,
    ...overrides,
  };
}
