/* CoverPicker modal — opens on demand from the library card "..." menu
   and the Listen-view "Change cover" button.

   Asserts: the four search-tab states (loading → ready / empty / error),
   the pick-success round-trip, the Remove-cover destructive button, AND
   (plan 40) the three-tab UI, upload happy/sad paths, framing PATCH,
   and the account-default-tab seam. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { CoverPicker } from './cover-picker';
import { accountSlice } from '../store/account-slice';
import type { CoverCandidate } from '../lib/types';

/* Each test customises the mock return value before importing the
   component (which then resolves api.* via the module-level mock). */
const findCoverCandidates = vi.fn();
const setCover = vi.fn();
const removeCover = vi.fn();
const uploadCover = vi.fn();
const patchCoverFraming = vi.fn();
const setDesignedCover = vi.fn();
const findStagedCoverCandidates = vi.fn();
const uploadStagedCover = vi.fn();
vi.mock('../lib/api', () => ({
  api: {
    findCoverCandidates: (...args: unknown[]) => findCoverCandidates(...args),
    setCover: (...args: unknown[]) => setCover(...args),
    removeCover: (...args: unknown[]) => removeCover(...args),
    uploadCover: (...args: unknown[]) => uploadCover(...args),
    patchCoverFraming: (...args: unknown[]) => patchCoverFraming(...args),
    setDesignedCover: (...args: unknown[]) => setDesignedCover(...args),
    findStagedCoverCandidates: (...args: unknown[]) => findStagedCoverCandidates(...args),
    uploadStagedCover: (...args: unknown[]) => uploadStagedCover(...args),
    stagedCoverPreviewUrl: (tempId: string, key: string) =>
      `/api/import/${tempId}/cover/preview/${encodeURIComponent(key)}`,
    stagedDesignedPreviewUrl: (tempId: string, fields: { title: string; isStandalone: boolean }) =>
      `/api/import/${tempId}/cover/designed-preview?title=${encodeURIComponent(fields.title)}&standalone=${fields.isStandalone}`,
  },
  UploadCoverError: class extends Error {
    constructor(
      public kind: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

const TWO_CANDIDATES: CoverCandidate[] = [
  {
    id: 'openlibrary:11',
    source: 'openlibrary',
    coverUrl: 'https://covers/11-L.jpg',
    edition: 'Alpha · 2020',
  },
  { id: 'apple:22', source: 'apple', coverUrl: 'https://covers/22-L.jpg', edition: 'Beta · 2021' },
];

beforeEach(() => {
  findCoverCandidates.mockReset();
  setCover.mockReset();
  removeCover.mockReset();
  uploadCover.mockReset();
  patchCoverFraming.mockReset();
  setDesignedCover.mockReset();
  findStagedCoverCandidates.mockReset();
  uploadStagedCover.mockReset();
});

type RenderOpts = {
  defaultTab?: 'search' | 'upload';
} & Partial<React.ComponentProps<typeof CoverPicker>>;

function makeStore(defaultTab: 'search' | 'upload' = 'search') {
  return configureStore({
    reducer: { account: accountSlice.reducer },
    preloadedState: {
      account: {
        ...accountSlice.getInitialState(),
        coverPickerDefaultTab: defaultTab,
      },
    },
  });
}

function renderPicker({ defaultTab = 'search', ...overrides }: RenderOpts = {}) {
  const onClose = vi.fn();
  const onPicked = vi.fn();
  const onFramingChanged = vi.fn();
  const store = makeStore(defaultTab);
  const utils = render(
    <Provider store={store}>
      <CoverPicker
        open
        target={{ kind: 'book', bookId: 'bk_test' }}
        currentCoverSource={null}
        bookTitle="the Coalfall Commission"
        bookAuthor="Della Renwick"
        onClose={onClose}
        onPicked={onPicked}
        onFramingChanged={onFramingChanged}
        {...overrides}
      />
    </Provider>,
  );
  return { onClose, onPicked, onFramingChanged, store, ...utils };
}

describe('CoverPicker — rendering states (Search tab)', () => {
  it('is a labelled modal dialog named by the book title (#5997)', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    renderPicker();
    const dialog = screen.getByRole('dialog', { name: 'the Coalfall Commission' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toBe(screen.getByTestId('cover-picker'));
    await waitFor(() => expect(screen.getByTestId('cover-grid')).toBeInTheDocument());
  });

  it('renders the candidate grid once the request resolves', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    renderPicker();

    expect(findCoverCandidates).toHaveBeenCalledWith('bk_test');

    await waitFor(() => expect(screen.getByTestId('cover-grid')).toBeInTheDocument());
    expect(screen.getByTestId('cover-candidate-openlibrary:11')).toBeInTheDocument();
    expect(screen.getByTestId('cover-candidate-apple:22')).toBeInTheDocument();
  });

  it('renders the empty-state copy naming all three sources', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    renderPicker();
    await screen.findByText(/across openlibrary, apple books, and google books/i);
    /* The Designed tile is still offered when no provider has a match. */
    expect(screen.getByTestId('cover-grid').children).toHaveLength(1);
  });

  it('renders a source badge on each candidate', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    renderPicker();
    await screen.findByTestId('cover-grid');
    expect(screen.getByTestId('cover-source-openlibrary:11')).toHaveTextContent(/openlibrary/i);
    expect(screen.getByTestId('cover-source-apple:22')).toHaveTextContent(/apple/i);
  });

  it('renders an error state with a retry button when the fetch fails', async () => {
    findCoverCandidates.mockRejectedValueOnce(new Error('upstream offline'));
    findCoverCandidates.mockResolvedValueOnce({ candidates: TWO_CANDIDATES });
    renderPicker();

    await screen.findByText(/upstream offline/i);
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    await screen.findByTestId('cover-grid');
    expect(findCoverCandidates).toHaveBeenCalledTimes(2);
  });
});

describe('CoverPicker — pick flow (Search tab)', () => {
  it('calls api.setCover with the chosen candidateId, fires onPicked, and closes', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    setCover.mockResolvedValue({ coverImageUrl: '/api/books/bk_test/cover' });

    const { onClose, onPicked } = renderPicker();
    const tile = await screen.findByTestId('cover-candidate-apple:22');
    fireEvent.click(tile);

    await waitFor(() => expect(setCover).toHaveBeenCalledWith('bk_test', 'apple:22'));
    expect(onPicked).toHaveBeenCalledWith({ coverImageUrl: '/api/books/bk_test/cover' });
    expect(onClose).toHaveBeenCalled();
  });

  it('surfaces a save error without closing so the user can retry', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    setCover.mockRejectedValue(new Error('download blew up'));

    const { onClose, onPicked } = renderPicker();
    const tile = await screen.findByTestId('cover-candidate-openlibrary:11');
    fireEvent.click(tile);

    await screen.findByText(/download blew up/i);
    expect(onPicked).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('CoverPicker — remove flow', () => {
  it('renders the Remove cover button only when currentCoverUrl is set', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    renderPicker();
    await screen.findByTestId('cover-grid');
    expect(screen.queryByRole('button', { name: /remove cover/i })).not.toBeInTheDocument();
  });

  it('renders Remove cover when currentCoverUrl is set, calls api.removeCover and passes the returned URL on click', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    removeCover.mockResolvedValue({ coverImageUrl: '/api/books/bk_test/cover?v=2' });

    const { onClose, onPicked } = renderPicker({ currentCoverUrl: '/api/books/bk_test/cover' });
    await screen.findByTestId('cover-grid');
    fireEvent.click(screen.getByRole('button', { name: /remove cover/i }));

    await waitFor(() => expect(removeCover).toHaveBeenCalledWith('bk_test'));
    expect(onPicked).toHaveBeenCalledWith({ coverImageUrl: '/api/books/bk_test/cover?v=2' });
    expect(onClose).toHaveBeenCalled();
  });
});

describe('CoverPicker — closed state', () => {
  it('renders nothing when open=false and never calls the API', () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    render(
      <Provider store={makeStore()}>
        <CoverPicker
          open={false}
          target={{ kind: 'book', bookId: 'bk_test' }}
          currentCoverSource={null}
          bookTitle="the Coalfall Commission"
          bookAuthor="Della Renwick"
          onClose={() => {}}
          onPicked={() => {}}
        />
      </Provider>,
    );
    expect(screen.queryByTestId('cover-picker')).not.toBeInTheDocument();
    expect(findCoverCandidates).not.toHaveBeenCalled();
  });
});

/* ---------- Plan 40 — tabs + upload + framing ---------- */

describe('CoverPicker — tabs (plan 40)', () => {
  it('renders all three tabs; Frame is disabled until a cover is pinned', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    renderPicker();
    await screen.findByTestId('tab-search');
    expect(screen.getByTestId('tab-search')).toBeInTheDocument();
    expect(screen.getByTestId('tab-upload')).toBeInTheDocument();
    expect(screen.getByTestId('tab-frame')).toBeDisabled();
  });

  it('Frame tab is enabled when currentCoverUrl is set', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    renderPicker({ currentCoverUrl: '/api/books/bk_test/cover' });
    await screen.findByTestId('tab-frame');
    expect(screen.getByTestId('tab-frame')).not.toBeDisabled();
  });

  it("honours the account's coverPickerDefaultTab='upload' setting on open", async () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    renderPicker({ defaultTab: 'upload' });
    /* Upload panel renders the dropzone; Search panel would render the
       grid or empty-state. */
    await screen.findByTestId('upload-dropzone');
    expect(screen.queryByTestId('cover-grid')).not.toBeInTheDocument();
  });

  it("defaults to Search when coverPickerDefaultTab is unset or 'search'", async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    renderPicker({ defaultTab: 'search' });
    await screen.findByTestId('cover-grid');
    expect(screen.queryByTestId('upload-dropzone')).not.toBeInTheDocument();
  });
});

describe('CoverPicker — Upload tab (plan 40)', () => {
  function makeFile(name: string, type: string, sizeBytes = 100): File {
    const blob = new Blob([new Uint8Array(sizeBytes)], { type });
    return new File([blob], name, { type });
  }

  it('uploads a JPEG and auto-switches to the Frame tab on success', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    uploadCover.mockResolvedValue({
      coverImageUrl: '/api/books/bk_test/cover',
      originalFilename: 'mine.jpg',
    });

    const { onPicked } = renderPicker({ defaultTab: 'upload' });
    const input = await screen.findByTestId('upload-input');

    const file = makeFile('mine.jpg', 'image/jpeg');
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    await waitFor(() => expect(uploadCover).toHaveBeenCalledWith('bk_test', file));
    expect(onPicked).toHaveBeenCalledWith({ coverImageUrl: '/api/books/bk_test/cover' });
    /* Auto-switch to Frame — preview should be in the DOM. */
    await screen.findByTestId('frame-preview');
  });

  it('rejects an unsupported MIME without firing api.uploadCover', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    renderPicker({ defaultTab: 'upload' });
    const input = await screen.findByTestId('upload-input');

    const file = makeFile('x.gif', 'image/gif');
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(uploadCover).not.toHaveBeenCalled();
    expect(await screen.findByTestId('upload-error')).toHaveTextContent(/jpeg and png/i);
  });

  it('rejects oversize uploads (> 10 MB) client-side', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    renderPicker({ defaultTab: 'upload' });
    const input = await screen.findByTestId('upload-input');

    const file = makeFile('big.jpg', 'image/jpeg', 11 * 1024 * 1024);
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(uploadCover).not.toHaveBeenCalled();
    expect(await screen.findByTestId('upload-error')).toHaveTextContent(/10 mb/i);
  });
});

describe('CoverPicker — Frame tab (plan 40)', () => {
  /* Uses real timers + waitFor so we don't fight Testing Library's
     own polling. The 300 ms debounce + 1 s waitFor headroom is plenty. */
  it('fires debounced PATCH on zoom change with the new zoom value', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    patchCoverFraming.mockResolvedValue(undefined);

    const { onFramingChanged } = renderPicker({
      currentCoverUrl: '/api/books/bk_test/cover',
      currentFraming: { offsetX: 0, offsetY: 0, zoom: 1 },
    });

    fireEvent.click(screen.getByTestId('tab-frame'));
    const zoom = await screen.findByTestId('frame-zoom');
    fireEvent.change(zoom, { target: { value: '1.5' } });

    await waitFor(() => expect(patchCoverFraming).toHaveBeenCalled(), { timeout: 1500 });
    expect(patchCoverFraming).toHaveBeenCalledWith(
      'bk_test',
      expect.objectContaining({ zoom: 1.5 }),
    );
    await waitFor(() => expect(onFramingChanged).toHaveBeenCalled());
  });

  /* #5965/#5968 — a cover URL safeImageSrc rejects (e.g. a blob: URL) is treated
     like no cover: the Frame tab is disabled and the preview never mounts, so no
     <img src=""> is rendered (React 19 warns on that). Remove cover stays. */
  it('disables the Frame tab when the cover URL is not a safe image URL', () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    renderPicker({
      currentCoverUrl: 'blob:http://localhost/abc',
      currentFraming: { offsetX: 0, offsetY: 0, zoom: 1 },
    });

    expect(screen.getByTestId('tab-frame')).toBeDisabled();
    fireEvent.click(screen.getByTestId('tab-frame'));
    expect(screen.queryByTestId('frame-preview')).toBeNull();
    expect(screen.getByText('Remove cover')).toBeInTheDocument();
    expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('empty string');
    errorSpy.mockRestore();
  });

  it('Reset framing button restores defaults via the same PATCH path', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    patchCoverFraming.mockResolvedValue(undefined);

    renderPicker({
      currentCoverUrl: '/api/books/bk_test/cover',
      currentFraming: { offsetX: 40, offsetY: -20, zoom: 1.8 },
    });

    fireEvent.click(screen.getByTestId('tab-frame'));
    fireEvent.click(await screen.findByTestId('frame-reset'));

    await waitFor(
      () =>
        expect(patchCoverFraming).toHaveBeenCalledWith('bk_test', {
          offsetX: 0,
          offsetY: 0,
          zoom: 1,
        }),
      { timeout: 1500 },
    );
  });
});

describe('CoverPicker — Designed tile and Remove (book mode, #4013)', () => {
  it('puts the Designed tile first in the grid, calls setDesignedCover and passes the URL', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    setDesignedCover.mockResolvedValue({ coverImageUrl: '/api/books/bk_test/cover?v=3' });
    const { onClose, onPicked } = renderPicker();
    await screen.findByTestId('cover-candidate-apple:22');
    const tile = screen.getByTestId('cover-designed');
    expect(screen.getByTestId('cover-grid').firstElementChild).toBe(tile);
    fireEvent.click(tile);

    await waitFor(() => expect(setDesignedCover).toHaveBeenCalledWith('bk_test'));
    expect(onPicked).toHaveBeenCalledWith({ coverImageUrl: '/api/books/bk_test/cover?v=3' });
    expect(onClose).toHaveBeenCalled();
  });

  it('says the fonts are still downloading, keeping the grid, when the Designed save is a 422 cover_fonts_pending', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    setDesignedCover.mockRejectedValue(
      Object.assign(
        new Error(
          'Designed cover save failed (422): {"error":"cover_fonts_pending","code":"cover_fonts_pending","script":"cjk-sc"}',
        ),
        { code: 'cover_fonts_pending', script: 'cjk-sc' },
      ),
    );
    const { onClose } = renderPicker();
    await screen.findByTestId('cover-candidate-apple:22');
    fireEvent.click(screen.getByTestId('cover-designed'));

    const msg = await screen.findByTestId('designed-error');
    expect(msg).toHaveTextContent(
      'Chinese cover fonts are still downloading. Try again in a minute.',
    );
    expect(screen.queryByText(/cover_fonts_pending|\{/)).not.toBeInTheDocument();
    expect(screen.getByTestId('cover-candidate-apple:22')).toBeInTheDocument();
    expect(screen.getByTestId('cover-designed')).toBeEnabled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says a designed cover is unavailable, keeping the grid, on designed_unavailable', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    setDesignedCover.mockRejectedValue(
      Object.assign(
        new Error(
          'Designed cover save failed (422): {"error":"designed_unavailable","code":"designed_unavailable"}',
        ),
        { code: 'designed_unavailable' },
      ),
    );
    renderPicker();
    await screen.findByTestId('cover-candidate-apple:22');
    fireEvent.click(screen.getByTestId('cover-designed'));

    const msg = await screen.findByTestId('designed-error');
    expect(msg).toHaveTextContent(/can.t be drawn for this book/i);
    expect(msg.textContent).not.toMatch(/designed_unavailable|\{/);
    expect(screen.getByTestId('cover-candidate-apple:22')).toBeInTheDocument();
  });

  it("shows the server's own sentence when the Designed save fails without a code", async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    const sentence =
      'Files could not be read or written. Check free disk space and folder permissions.';
    setDesignedCover.mockRejectedValue(
      Object.assign(new Error(`Designed cover save failed (500): {"error":"${sentence}"}`), {
        code: undefined,
        serverError: sentence,
      }),
    );
    renderPicker();
    await screen.findByTestId('cover-candidate-apple:22');
    fireEvent.click(screen.getByTestId('cover-designed'));

    const msg = await screen.findByTestId('designed-error');
    expect(msg).toHaveTextContent(sentence);
    expect(msg.textContent).not.toMatch(/Try again|\{/);
  });

  it('falls back to the generic line when the failure body has no error', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    setDesignedCover.mockRejectedValue(new Error('Designed cover save failed (502): <html>'));
    renderPicker();
    await screen.findByTestId('cover-candidate-apple:22');
    fireEvent.click(screen.getByTestId('cover-designed'));

    const msg = await screen.findByTestId('designed-error');
    expect(msg).toHaveTextContent("Couldn't save the designed cover. Try again.");
  });

  it('keeps the Designed tile when the search fails', async () => {
    findCoverCandidates.mockRejectedValue(new Error('upstream offline'));
    renderPicker();
    await screen.findByText(/upstream offline/i);
    expect(screen.getByTestId('cover-designed')).toBeEnabled();
  });

  it('gives the Designed tile a 44px touch target on a coarse pointer', () => {
    findCoverCandidates.mockResolvedValue({ candidates: [] });
    renderPicker();
    expect(screen.getByTestId('cover-designed')).toHaveClass(
      'min-h-[44px]',
      'min-w-[44px]',
      'fine-pointer:min-h-0',
      'fine-pointer:min-w-0',
    );
  });

  it('hides Remove cover when the current cover is the designed one', async () => {
    findCoverCandidates.mockResolvedValue({ candidates: TWO_CANDIDATES });
    renderPicker({
      currentCoverUrl: '/api/books/bk_test/cover',
      currentCoverSource: 'designed',
    });
    await screen.findByTestId('cover-candidate-apple:22');
    expect(screen.queryByRole('button', { name: /remove cover/i })).not.toBeInTheDocument();
  });
});

describe('CoverPicker — staging mode (#4013)', () => {
  const STAGING = {
    kind: 'staging' as const,
    tempId: 'tmp_1',
    fields: {
      title: 'the Coalfall Commission',
      author: 'Della Renwick',
      series: null,
      seriesPosition: null,
      language: 'en',
    },
  };
  const STAGED = [
    {
      id: 'embedded',
      source: 'epub' as const,
      coverUrl: '/api/import/tmp_1/cover/preview/embedded',
    },
    ...TWO_CANDIDATES,
  ];

  beforeEach(() => {
    findStagedCoverCandidates.mockResolvedValue({ candidates: STAGED });
  });

  it('lists the staged candidates and returns a preview choice', async () => {
    const { onPicked, onClose } = renderPicker({ target: STAGING });
    fireEvent.click(await screen.findByTestId('cover-candidate-apple:22'));

    expect(findStagedCoverCandidates).toHaveBeenCalledWith('tmp_1', {
      title: 'the Coalfall Commission',
      author: 'Della Renwick',
    });
    expect(findCoverCandidates).not.toHaveBeenCalled();
    expect(setCover).not.toHaveBeenCalled();
    expect(onPicked).toHaveBeenCalledWith({
      coverImageUrl: '/api/import/tmp_1/cover/preview/candidate%3Aapple%3A22',
      cover: { kind: 'preview', choiceKey: 'candidate:apple:22' },
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('returns the embedded cover under its own key', async () => {
    const { onPicked } = renderPicker({ target: STAGING });
    fireEvent.click(await screen.findByTestId('cover-candidate-embedded'));
    expect(onPicked).toHaveBeenCalledWith({
      coverImageUrl: '/api/import/tmp_1/cover/preview/embedded',
      cover: { kind: 'preview', choiceKey: 'embedded' },
    });
  });

  it('previews the designed cover and returns a designed choice', async () => {
    const { onPicked, onClose } = renderPicker({ target: STAGING });
    await screen.findByTestId('cover-candidate-apple:22');
    const tile = screen.getByTestId('cover-designed');
    const url =
      '/api/import/tmp_1/cover/designed-preview?title=the%20Coalfall%20Commission&standalone=true';
    expect(tile.querySelector('img')).toHaveAttribute('src', url);
    fireEvent.click(tile);
    expect(setDesignedCover).not.toHaveBeenCalled();
    expect(onPicked).toHaveBeenCalledWith({ coverImageUrl: url, cover: { kind: 'designed' } });
    expect(onClose).toHaveBeenCalled();
  });

  it('never offers Remove cover', async () => {
    renderPicker({ target: STAGING, currentCoverUrl: '/api/import/tmp_1/cover/preview/embedded' });
    await screen.findByTestId('cover-candidate-apple:22');
    expect(screen.queryByRole('button', { name: /remove cover/i })).not.toBeInTheDocument();
  });

  it("returns choiceKey 'upload' after an upload", async () => {
    uploadStagedCover.mockResolvedValue({ choiceKey: 'upload' });
    const { onPicked } = renderPicker({ target: STAGING, defaultTab: 'upload' });
    const file = new File([new Uint8Array(10)], 'mine.jpg', { type: 'image/jpeg' });
    await act(async () => {
      fireEvent.change(await screen.findByTestId('upload-input'), { target: { files: [file] } });
    });

    expect(uploadStagedCover).toHaveBeenCalledWith('tmp_1', file);
    expect(uploadCover).not.toHaveBeenCalled();
    expect(onPicked).toHaveBeenCalledWith({
      coverImageUrl: expect.stringMatching(/^\/api\/import\/tmp_1\/cover\/preview\/upload\?v=\d+$/),
      cover: { kind: 'preview', choiceKey: 'upload' },
    });
    await screen.findByTestId('frame-preview');
  });

  it('keeps Frame edits local and returns them with the current choice', async () => {
    const url = '/api/import/tmp_1/cover/preview/candidate%3Aapple%3A22';
    const { onPicked } = renderPicker({ target: STAGING, currentCoverUrl: url });
    fireEvent.click(screen.getByTestId('tab-frame'));
    fireEvent.change(await screen.findByTestId('frame-zoom'), { target: { value: '1.5' } });

    expect(onPicked).toHaveBeenCalledWith({
      coverImageUrl: url,
      cover: {
        kind: 'preview',
        choiceKey: 'candidate:apple:22',
        framing: { offsetX: 0, offsetY: 0, zoom: 1.5 },
      },
    });
    /* Longer than the book-mode PATCH debounce. */
    await act(() => new Promise((r) => setTimeout(r, 400)));
    expect(patchCoverFraming).not.toHaveBeenCalled();
  });

  it('disables Frame while the current cover is the designed preview', () => {
    renderPicker({
      target: STAGING,
      currentCoverUrl: '/api/import/tmp_1/cover/designed-preview?title=x',
    });
    expect(screen.getByTestId('tab-frame')).toBeDisabled();
  });
});
