/* The cover tile on the details screen (#4013, plan 302 Task 10). */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { manuscriptSlice } from '../store/manuscript-slice';
import { librarySlice } from '../store/library-slice';
import { uiSlice } from '../store/ui-slice';
import { accountSlice } from '../store/account-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { ToastStack } from './toast-stack';
import { ConfirmMetadataView } from '../views/confirm-metadata';
import { useStagedCoverChoice, type CoverFields } from './confirm-cover-tile';
import { api, CoverPreviewExpiredError } from '../lib/api';
import type { ConfirmBookResponse, CoverCandidate, ImportCandidate } from '../lib/types';

const candidate: ImportCandidate = {
  tempId: 'imp_test',
  format: 'epub',
  title: 'The Hollow Tide',
  author: 'Della Renwick',
  series: null,
  seriesPosition: null,
  sourceText: 'body',
  wordCount: 1000,
  byteSize: 1000,
  chapters: [{ id: 1, title: 'Chapter 1' }],
};

const hits: CoverCandidate[] = [
  { id: 'openlibrary:1', source: 'openlibrary', coverUrl: 'https://example.test/1.jpg' },
];

const confirmed: ConfirmBookResponse = {
  bookId: 'b1',
  manuscriptId: 'm1',
  title: 'The Hollow Tide',
  author: 'Della Renwick',
  series: 'Standalones',
  seriesPosition: null,
  isStandalone: true,
  coverImageUrl: '/api/books/b1/cover?v=7',
  format: 'epub',
  wordCount: 1000,
  byteSize: 1000,
  uploadedAt: '2026-12-17T00:00:00.000Z',
  sourceText: '',
  paths: { bookDir: 'd', manuscript: 'm', dotAudiobook: 'a' },
};

let search: MockInstance<typeof api.findStagedCoverCandidates>;
let probe: MockInstance<typeof api.probeStagedPreview>;
let confirm: MockInstance<typeof api.confirmBook>;

beforeEach(() => {
  search = vi.spyOn(api, 'findStagedCoverCandidates').mockResolvedValue({ candidates: hits });
  probe = vi.spyOn(api, 'probeStagedPreview').mockResolvedValue({ ok: true });
  confirm = vi.spyOn(api, 'confirmBook').mockResolvedValue(confirmed);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderView(over: Partial<ImportCandidate> = {}) {
  const store = configureStore({
    reducer: {
      manuscript: manuscriptSlice.reducer,
      library: librarySlice.reducer,
      ui: uiSlice.reducer,
      account: accountSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
    preloadedState: {
      manuscript: {
        ...manuscriptSlice.getInitialState(),
        importCandidate: { ...candidate, ...over },
      },
      library: { loaded: true, error: null, authors: [], books: [], pausedSnapshots: {} },
    },
  });
  return {
    store,
    ...render(
      <Provider store={store}>
        <ConfirmMetadataView />
        <ToastStack />
      </Provider>,
    ),
  };
}

const tileImage = () => screen.getByTestId('confirm-cover-image') as HTMLImageElement;
const submit = () =>
  userEvent.click(screen.getByRole('button', { name: /save book and start analysis/i }));
const sentCover = (call = 0) => confirm.mock.calls[call][0].cover;
const loadCandidate = async () =>
  fireEvent.load(await screen.findByTestId('confirm-cover-candidate'));

describe('confirm cover tile', () => {
  it('shows the embedded cover by default and does not search', async () => {
    renderView({ hasEmbeddedCover: true });
    expect(tileImage().getAttribute('src')).toContain('/cover/preview/embedded');
    expect(screen.getByText('From your EPUB')).toBeInTheDocument();
    await submit();
    expect(sentCover()).toEqual({ kind: 'preview', choiceKey: 'embedded' });
    expect(search).not.toHaveBeenCalled();
  });

  it('shows the designed placeholder, then swaps in the first candidate once it loads', async () => {
    renderView();
    await waitFor(() => expect(tileImage().getAttribute('src')).toContain('designed-preview'));
    expect(screen.getByText('Still looking…')).toBeInTheDocument();
    await loadCandidate();
    expect(tileImage().getAttribute('src')).toContain('/cover/preview/candidate%3Aopenlibrary%3A1');
    expect(screen.getByText('Found on OpenLibrary')).toBeInTheDocument();
    await submit();
    expect(sentCover()).toEqual({ kind: 'preview', choiceKey: 'candidate:openlibrary:1' });
  });

  it('sends auto when confirmed while still searching', async () => {
    search.mockReturnValue(new Promise(() => {}));
    renderView();
    await submit();
    expect(sentCover()).toEqual({ kind: 'auto' });
  });

  it('gives the optimistic library card the response cover URL', async () => {
    const { store } = renderView({ hasEmbeddedCover: true });
    await submit();
    await waitFor(() => expect(store.getState().library.books).toHaveLength(1));
    expect(store.getState().library.books[0].coverImageUrl).toBe('/api/books/b1/cover?v=7');
  });

  it('re-previews once and re-confirms after an expired preview', async () => {
    confirm.mockRejectedValueOnce(new CoverPreviewExpiredError());
    renderView({ hasEmbeddedCover: true });
    await submit();
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(probe).toHaveBeenCalledWith(expect.stringContaining('/cover/preview/embedded'));
    expect(sentCover(1)).toEqual({ kind: 'preview', choiceKey: 'embedded' });
    expect(screen.queryByText(/That cover expired/)).not.toBeInTheDocument();
  });

  it('sends auto after a second expiry and the notice outlives the screen', async () => {
    confirm
      .mockRejectedValueOnce(new CoverPreviewExpiredError())
      .mockRejectedValueOnce(new CoverPreviewExpiredError())
      .mockResolvedValueOnce(confirmed);
    renderView({ hasEmbeddedCover: true });
    await submit();
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(3));
    expect(sentCover(2)).toEqual({ kind: 'auto' });
    /* The book is created and this view unmounts; the notice must remain. */
    await waitFor(() => expect(screen.queryByTestId('confirm-cover-image')).not.toBeInTheDocument());
    expect(
      await screen.findByText(
        "That cover expired before you confirmed, so we'll find one for you after import.",
      ),
    ).toBeInTheDocument();
    expect(confirm.mock.calls.map((c) => c[0].title)).toEqual(Array(3).fill('The Hollow Tide'));
  });

  it('shows No cover yet and sends auto when no cover can be designed', async () => {
    search.mockResolvedValue({ candidates: [] });
    probe.mockResolvedValue({ ok: false, status: 422, code: 'designed_unavailable' });
    renderView();
    expect(await screen.findByText('No cover yet')).toBeInTheDocument();
    await submit();
    expect(sentCover()).toEqual({ kind: 'auto' });
  });

  it('shows No cover yet when the designed image fails to load', async () => {
    search.mockResolvedValue({ candidates: [] });
    renderView();
    fireEvent.error(await screen.findByTestId('confirm-cover-image'));
    expect(screen.getByText('No cover yet')).toBeInTheDocument();
  });

  it.each([
    ['cjk-sc', 'Chinese'],
    ['cjk-jp', 'Japanese'],
  ] as const)(
    'says the %s fonts are downloading and Try again re-requests',
    async (script, name) => {
      search.mockResolvedValue({ candidates: [] });
      probe.mockResolvedValueOnce({ ok: false, status: 422, code: 'cover_fonts_pending', script });
      renderView();
      expect(
        await screen.findByText(
          `${name} cover fonts are still downloading. Try again in a minute.`,
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText('No cover yet')).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(tileImage().getAttribute('src')).toContain('designed-preview'));
      expect(screen.queryByText(/still downloading/)).not.toBeInTheDocument();
    },
  );

  it('reports an expired import from the designed preview', async () => {
    probe.mockResolvedValue({ ok: false, status: 410, code: 'staging_expired' });
    renderView();
    expect(
      await screen.findByText('Import expired or already consumed. Please re-upload.'),
    ).toBeInTheDocument();
  });

  it('puts the tile above the fields on a phone and to the left from sm', () => {
    renderView();
    const tile = screen.getByTestId('confirm-cover-tile');
    expect(tile.parentElement).toHaveClass('flex', 'flex-col', 'sm:flex-row');
    expect(tile.parentElement?.firstElementChild).toBe(tile);
  });

  it('opens the staging picker from Change and confirms what was picked there', async () => {
    renderView({ hasEmbeddedCover: true });
    const change = screen.getByRole('button', { name: 'Change' });
    expect(change).toHaveClass('min-h-[44px]');
    await userEvent.click(change);
    await userEvent.click(await screen.findByTestId('cover-candidate-openlibrary:1'));
    expect(screen.queryByTestId('cover-picker')).not.toBeInTheDocument();
    expect(screen.getByText('Found on OpenLibrary')).toBeInTheDocument();
    await submit();
    expect(sentCover()).toEqual({ kind: 'preview', choiceKey: 'candidate:openlibrary:1' });
  });
});

describe('useStagedCoverChoice', () => {
  const fields: CoverFields = {
    title: 'Old Title',
    author: 'A',
    series: '',
    seriesPosition: null,
    isStandalone: true,
    language: 'en',
  };
  const setup = () =>
    renderHook((f: CoverFields) => useStagedCoverChoice('imp_test', f), {
      initialProps: fields,
    });
  const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 750)));

  it('keeps an explicit preview pick through title edits', async () => {
    const { result, rerender } = setup();
    await settle();
    act(() =>
      result.current.pick({
        coverImageUrl: '/api/import/imp_test/cover/preview/upload?v=1',
        cover: { kind: 'preview', choiceKey: 'upload' },
      }),
    );
    search.mockClear();
    rerender({ ...fields, title: 'New Title' });
    await settle();
    act(() => result.current.onCandidateLoad());
    expect(search).not.toHaveBeenCalled();
    expect(result.current.confirmCover).toEqual({ kind: 'preview', choiceKey: 'upload' });
    expect(result.current.provenance).toBe('upload');
    expect(result.current.previewUrl).toBe('/api/import/imp_test/cover/preview/upload?v=1');
  });

  it('re-previews a picked designed cover on title edits and confirms it as designed', async () => {
    const { result, rerender } = setup();
    await settle();
    act(() => result.current.pick({ coverImageUrl: '/ignored', cover: { kind: 'designed' } }));
    probe.mockClear();
    rerender({ ...fields, title: 'New Title' });
    expect(probe).not.toHaveBeenCalled(); // debounced
    await settle();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(result.current.previewUrl).toContain('title=New+Title');
    expect(result.current.confirmCover).toEqual({ kind: 'designed' });
    expect(result.current.provenance).toBe('designed');
  });

  it('searches again when the title changes before any pick', async () => {
    const { rerender } = setup();
    await settle();
    rerender({ ...fields, title: 'New Title' });
    await settle();
    expect(search).toHaveBeenLastCalledWith('imp_test', { title: 'New Title', author: 'A' });
  });
});

describe('api.probeStagedPreview', () => {
  it('reports the status, code and script of a refusal', async () => {
    probe.mockRestore();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ code: 'cover_fonts_pending', script: 'cjk-jp' }), {
          status: 422,
        }),
      ),
    );
    await expect(api.probeStagedPreview('/x')).resolves.toEqual({
      ok: false,
      status: 422,
      code: 'cover_fonts_pending',
      script: 'cjk-jp',
    });
  });
});
