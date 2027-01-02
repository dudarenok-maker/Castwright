import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { countHistoryEntries } from '../lib/history-index';
import { uiActions, uiSlice } from '../store/ui-slice';
import { MergeCover } from './merge-cover';

function mount(initialEntries = ['/a', '/b']) {
  const store = configureStore({ reducer: { ui: uiSlice.reducer } });
  const router = createMemoryRouter([{ path: '*', element: <MergeCover /> }], {
    initialEntries,
    initialIndex: 1,
  });
  render(
    <Provider store={store}>
      <RouterProvider router={router} />
    </Provider>,
  );
  const merging = (bookId: string | null) =>
    act(() => void store.dispatch(uiActions.setMergingBook(bookId)));
  return { router, merging };
}

describe('MergeCover (#6866)', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('covers the page at once and says why after a moment', async () => {
    vi.useFakeTimers();
    const t = mount();
    expect(screen.queryByTestId('merge-cover')).toBeNull();
    t.merging('b');

    const cover = screen.getByTestId('merge-cover');
    expect(cover.parentElement).toBe(document.body);
    expect(cover.hasAttribute('data-page-lock-cover')).toBe(true);
    expect(cover).toHaveAttribute('aria-live', 'polite');
    await act(() => vi.advanceTimersByTimeAsync(299));
    expect(screen.queryByText('Merging characters…')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(cover).toHaveTextContent('Merging characters…');
    t.merging(null);
    expect(screen.queryByTestId('merge-cover')).toBeNull();
  });

  it('holds back and forward while it covers the page, and lets them go after', async () => {
    const t = mount();
    t.merging('b');
    await act(() => t.router.navigate(-1) as Promise<void>);
    expect(t.router.state.location.pathname).toBe('/b');

    t.merging(null);
    await act(() => t.router.navigate(-1) as Promise<void>);
    expect(t.router.state.location.pathname).toBe('/a');
  });

  it('holds a Back to the same path with another query', async () => {
    const t = mount(['/a', '/a?profile=x']);
    t.merging('b');
    await act(() => t.router.navigate(-1) as Promise<void>);
    expect(t.router.state.location.search).toBe('?profile=x');
  });

  it('stops keeping moves of zero from the router when the cover goes', () => {
    countHistoryEntries();
    const heard = vi.fn();
    window.addEventListener('popstate', heard);
    const move = () => window.dispatchEvent(new PopStateEvent('popstate'));
    const t = mount();
    t.merging('b');
    move();
    expect(heard).not.toHaveBeenCalled();
    t.merging(null);
    move();
    expect(heard).toHaveBeenCalledTimes(1);
    window.removeEventListener('popstate', heard);
  });
});
