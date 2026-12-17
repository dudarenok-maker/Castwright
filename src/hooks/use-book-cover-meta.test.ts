// Plan 302 Task 11 (#4013) — the Analysing screen's cover lookup.

import { createElement, type ComponentProps, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBookCoverMeta } from './use-book-cover-meta';
import { librarySlice } from '../store/library-slice';
import { api, type CoverMeta } from '../lib/api';
import type { LibraryBook } from '../lib/types';

vi.mock('../lib/api', () => ({ api: { getCoverMeta: vi.fn() } }));

const getCoverMeta = vi.mocked(api.getCoverMeta);

const searchingMeta: CoverMeta = { coverImageUrl: null, source: null, searching: true };
const foundMeta: CoverMeta = {
  coverImageUrl: '/api/books/b1/cover?v=2',
  source: 'openlibrary',
  searching: false,
};
const legacyMeta: CoverMeta = { coverImageUrl: null, source: null, searching: false };

function render(bookId: string | null, books: LibraryBook[] = []) {
  const store = configureStore({
    reducer: { library: librarySlice.reducer },
    preloadedState: { library: { ...librarySlice.getInitialState(), books } },
  });
  return renderHook(({ id }: { id: string | null }) => useBookCoverMeta(id), {
    initialProps: { id: bookId },
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(Provider, { store } as ComponentProps<typeof Provider>, children),
  });
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  getCoverMeta.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useBookCoverMeta', () => {
  it('makes no call without a bookId', async () => {
    const { result } = render(null);
    await tick(10_000);
    expect(getCoverMeta).not.toHaveBeenCalled();
    expect(result.current).toEqual({ coverImageUrl: null, searching: false });
  });

  it('polls every 4 s while searching, then stops once the cover arrives', async () => {
    getCoverMeta.mockResolvedValueOnce(searchingMeta).mockResolvedValue(foundMeta);
    const { result } = render('b1');
    await tick(0);
    expect(result.current).toEqual({ coverImageUrl: null, searching: true });
    await tick(3999);
    expect(getCoverMeta).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(result.current).toEqual({ coverImageUrl: foundMeta.coverImageUrl, searching: false });
    await tick(20_000);
    expect(getCoverMeta).toHaveBeenCalledTimes(2);
  });

  it('a coverless legacy book makes exactly one call', async () => {
    getCoverMeta.mockResolvedValue(legacyMeta);
    const { result } = render('b1');
    await tick(60_000);
    expect(getCoverMeta).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual({ coverImageUrl: null, searching: false });
  });

  it('stops polling after 2 minutes and reports it is no longer searching', async () => {
    getCoverMeta.mockResolvedValue(searchingMeta);
    const { result } = render('b1');
    await tick(120_000);
    const calls = getCoverMeta.mock.calls.length;
    expect(result.current.searching).toBe(false);
    await tick(60_000);
    expect(getCoverMeta).toHaveBeenCalledTimes(calls);
  });

  it('keeps polling after one failed poll of a running search', async () => {
    getCoverMeta
      .mockResolvedValueOnce(searchingMeta)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(foundMeta);
    const { result } = render('b1');
    await tick(8000);
    expect(result.current.coverImageUrl).toBe(foundMeta.coverImageUrl);
  });

  it('retries when the first read fails, and picks up the cover on a later poll', async () => {
    getCoverMeta.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(foundMeta);
    const { result } = render('b1');
    await tick(0);
    expect(result.current).toEqual({ coverImageUrl: null, searching: false });
    await tick(4000);
    expect(result.current).toEqual({ coverImageUrl: foundMeta.coverImageUrl, searching: false });
    expect(getCoverMeta).toHaveBeenCalledTimes(2);
  });

  it('stops retrying a read that never succeeds after 2 minutes', async () => {
    getCoverMeta.mockRejectedValue(new Error('offline'));
    render('b1');
    await tick(120_000);
    const calls = getCoverMeta.mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    await tick(60_000);
    expect(getCoverMeta).toHaveBeenCalledTimes(calls);
  });

  it('stops polling on unmount', async () => {
    getCoverMeta.mockResolvedValue(searchingMeta);
    const { unmount } = render('b1');
    await tick(0);
    unmount();
    await tick(20_000);
    expect(getCoverMeta).toHaveBeenCalledTimes(1);
  });

  it('seeds the URL from the library before the first answer', () => {
    getCoverMeta.mockReturnValue(new Promise(() => {}));
    const { result } = render('b1', [
      { bookId: 'b1', coverImageUrl: '/api/books/b1/cover?v=1' } as LibraryBook,
    ]);
    expect(result.current.coverImageUrl).toBe('/api/books/b1/cover?v=1');
  });

  it("never shows the previous book's cover after bookId changes", async () => {
    getCoverMeta.mockResolvedValueOnce(foundMeta).mockReturnValue(new Promise(() => {}));
    const { result, rerender } = render('b1');
    await tick(0);
    rerender({ id: 'b2' });
    expect(result.current.coverImageUrl).toBeNull();
  });
});
