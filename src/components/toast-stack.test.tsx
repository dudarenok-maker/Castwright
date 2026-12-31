/* ToastStack — fixed bottom-right notification surface for transient
   errors / warnings / info. Tests render shape, dedupe rendering,
   close-button dismiss, and the 6 s auto-dismiss timer. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { ToastStack } from './toast-stack';
import { notificationsSlice, notificationsActions, type Toast } from '../store/notifications-slice';
import { castDesignSlice } from '../store/cast-design-slice';

// fs-58 Task 9 — retryReviewScript is a thunk that reads the manuscript/cast
// slices at click time; this store doesn't register them, and the Retry
// wiring test only needs to prove ToastStack dispatches it, not exercise
// its internals (those are covered by script-review-thunk.test.ts). Default
// mock behaves like a launched retry (returns true); the dead-end test below
// overrides it to return false, mirroring the real thunk's "book not loaded"
// no-op.
const retryReviewScriptMock = vi.fn((_bookId: string, _args: unknown): (() => boolean) => () => true);
vi.mock('../store/script-review-thunk', () => ({
  retryReviewScript: (bookId: string, args: unknown) => retryReviewScriptMock(bookId, args),
}));

vi.mock('../store', async () => {
  const actual = await vi.importActual<typeof import('../store')>('../store');
  return {
    ...actual,
    useAppDispatch: () => sharedStore.dispatch,
    useAppSelector: <T,>(sel: (s: ReturnType<typeof sharedStore.getState>) => T): T =>
      sel(sharedStore.getState()),
  };
});

let sharedStore: ReturnType<typeof makeStore>;

function makeStore() {
  return configureStore({
    reducer: { notifications: notificationsSlice.reducer, castDesign: castDesignSlice.reducer },
  });
}

function makeStoreWithToast(toast: Toast) {
  return configureStore({
    reducer: { notifications: notificationsSlice.reducer, castDesign: castDesignSlice.reducer },
    preloadedState: {
      notifications: { toasts: [toast] },
      castDesign: { active: null },
    },
  });
}

beforeEach(() => {
  sharedStore = makeStore();
});

describe('ToastStack — render', () => {
  it('renders nothing when there are no toasts', () => {
    const { container } = render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders one item per toast and shows the message text', () => {
    sharedStore.dispatch(
      notificationsActions.pushToast({ kind: 'error', message: 'export failed' }),
    );
    sharedStore.dispatch(notificationsActions.pushToast({ kind: 'info', message: 'all clear' }));
    render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
    expect(screen.getByText(/export failed/i)).toBeInTheDocument();
    expect(screen.getByText(/all clear/i)).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('renders a single toast when two pushes share a dedupeKey', () => {
    sharedStore.dispatch(
      notificationsActions.pushToast({ kind: 'error', message: 'first', dedupeKey: 'k' }),
    );
    sharedStore.dispatch(
      notificationsActions.pushToast({ kind: 'error', message: 'second', dedupeKey: 'k' }),
    );
    render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
    // Only the most recent (deduped) message renders.
    expect(screen.queryByText(/first/i)).not.toBeInTheDocument();
    expect(screen.getByText(/second/i)).toBeInTheDocument();
  });
});

describe('ToastStack — retryReview (fs-58 Task 9)', () => {
  beforeEach(() => {
    retryReviewScriptMock.mockClear();
    retryReviewScriptMock.mockImplementation((_bookId: string, _args: unknown) => (() => true));
  });

  it('renders a Retry button when the toast carries a retryReview scope, and does not for a plain toast', () => {
    sharedStore.dispatch(
      notificationsActions.pushToast({
        kind: 'error',
        message: 'Model failed to load.',
        retryReview: { bookId: 'b1', wholeBook: false, chapterId: 3, model: 'gemma' },
      }),
    );
    sharedStore.dispatch(notificationsActions.pushToast({ kind: 'error', message: 'no retry here' }));
    render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
    expect(screen.getAllByRole('button', { name: /^retry$/i })).toHaveLength(1);
  });

  it('clicking Retry dispatches retryReviewScript with the toast scope and dismisses the toast', () => {
    sharedStore.dispatch(
      notificationsActions.pushToast({
        kind: 'error',
        message: 'Model failed to load.',
        retryReview: { bookId: 'b1', wholeBook: false, chapterId: 3, model: 'gemma' },
      }),
    );
    render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /^retry$/i }));
    expect(retryReviewScriptMock).toHaveBeenCalledWith('b1', { wholeBook: false, chapterId: 3, model: 'gemma' });
    expect(sharedStore.getState().notifications.toasts).toHaveLength(0);
  });

  it('does not dismiss the toast when retryReviewScript no-ops (book not loaded), and nudges the user instead', () => {
    retryReviewScriptMock.mockImplementation((_bookId: string, _args: unknown) => (() => false));
    sharedStore.dispatch(
      notificationsActions.pushToast({
        kind: 'error',
        message: 'Model failed to load.',
        retryReview: { bookId: 'b1', wholeBook: false, chapterId: 3, model: 'gemma' },
      }),
    );
    render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /^retry$/i }));
    expect(retryReviewScriptMock).toHaveBeenCalledWith('b1', { wholeBook: false, chapterId: 3, model: 'gemma' });
    const toasts = sharedStore.getState().notifications.toasts;
    // Original toast is NOT dismissed on a dead-end retry...
    expect(toasts.some((t) => t.message === 'Model failed to load.')).toBe(true);
    // ...and a brief warn toast nudges the user to navigate back.
    expect(toasts.some((t) => t.kind === 'warn' && /open the book to retry the review/i.test(t.message))).toBe(true);
  });
});

describe('ToastStack — close button', () => {
  it('dismisses the toast when the X is clicked', () => {
    sharedStore.dispatch(
      notificationsActions.pushToast({ kind: 'warn', message: 'will go away' }),
    );
    render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
    expect(screen.getByText(/will go away/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /dismiss notification/i }));
    expect(sharedStore.getState().notifications.toasts).toHaveLength(0);
  });
});

describe('ToastStack — auto-dismiss timer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears the toast after the 6 s window elapses', () => {
    sharedStore.dispatch(
      notificationsActions.pushToast({ kind: 'error', message: 'transient' }),
    );
    render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
    expect(sharedStore.getState().notifications.toasts).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(sharedStore.getState().notifications.toasts).toHaveLength(0);
  });

  it('does not fire dismiss before the timer elapses', () => {
    sharedStore.dispatch(
      notificationsActions.pushToast({ kind: 'error', message: 'still here' }),
    );
    render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
    act(() => {
      vi.advanceTimersByTime(5999);
    });
    expect(sharedStore.getState().notifications.toasts).toHaveLength(1);
  });
});

describe('ToastStack — nudge routing', () => {
  it('renders a nudge toast via VoiceNudgeToast and does not auto-dismiss it', () => {
    vi.useFakeTimers();
    const store = makeStoreWithToast({
      id: 'n1', kind: 'info', message: 'New character «Mara» needs a voice', createdAt: Date.now(),
      nudge: { bookId: 'b1', characterIds: ['mara'], modelKey: 'qwen3-tts-0.6b', names: ['Mara'] },
    });
    // Override sharedStore so the mock's useAppSelector/useAppDispatch see the new store
    sharedStore = store as ReturnType<typeof makeStore>;
    render(<Provider store={store}><ToastStack /></Provider>);
    expect(screen.getByRole('button', { name: /design now/i })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(7000); });
    // still present after the 6s window — nudge toasts are sticky
    expect(screen.getByRole('button', { name: /design now/i })).toBeTruthy();
    vi.useRealTimers();
  });
});

/* #3084 F7 — a toast carrying `fixes` is the persistent reasoning-overflow
   notification. It is routed through ReasoningOverflowToast rather than
   ToastItem, and the point of that routing is what this test pins: ToastItem
   owns the 6 s auto-dismiss timer, so a fixes toast rendered through it would
   vanish while the user is still reading the fix list (and it is pushed
   exactly when the user has navigated AWAY from the run that failed).

   The three rows are the three shapes server-side `reasoningOverflowFixes`
   emits (server/src/routes/failure-taxonomy.ts): a `settingKey` (in-app
   Advanced Settings deep link), a label-only entry, and a `wikiPage`
   (outbound wiki link). */
describe('ToastStack — reasoning-overflow fixes routing (#3084 F7)', () => {
  it('renders a fixes toast, links both link shapes, and does not auto-dismiss it', () => {
    vi.useFakeTimers();
    try {
      const store = makeStoreWithToast({
        id: 'f1',
        kind: 'error',
        message: 'Gemini stopped after 65536 output tokens without finishing.',
        createdAt: Date.now(),
        fixes: [
          {
            label: 'Lower Gemini max input tokens per request',
            settingKey: 'analyzer.gemini.maxInputTokensPerRequest',
          },
          { label: 'Switch to a different analyzer model' },
          {
            label: 'Read: When a model thinks past its output limit',
            wikiPage: 'Analysis-and-the-Analyzer',
          },
        ],
      });
      /* Override sharedStore so the mock's useAppSelector/useAppDispatch see
         the new store — same reason as the nudge test above. */
      sharedStore = store as ReturnType<typeof makeStore>;
      render(
        <Provider store={store}>
          <ToastStack />
        </Provider>,
      );

      expect(screen.getByText('How to fix:')).toBeTruthy();
      const rows = screen.getAllByRole('listitem');
      expect(rows).toHaveLength(3);
      /* settingKey → in-app deep link. The URL is built by stageToHash, so its
         `#/` prefix and query name are the router's business, asserted here
         as the contract the Advanced view reads. */
      expect(rows[0].querySelector('a')?.getAttribute('href')).toBe(
        '#/advanced?focus=analyzer.gemini.maxInputTokensPerRequest',
      );
      /* label-only → plain text, NOT a dead link. */
      expect(rows[1].querySelector('a')).toBeNull();
      /* wikiPage → outbound wiki link, and never an in-app `#/` one. */
      expect(rows[2].querySelector('a')?.getAttribute('href')).toBe(
        'https://github.com/dudarenok-maker/Castwright/wiki/Analysis-and-the-Analyzer',
      );

      /* Well past ToastItem's 6 s window the list is still on screen. */
      act(() => {
        vi.advanceTimersByTime(7000);
      });
      expect(screen.getByText('How to fix:')).toBeTruthy();
      expect(rows[0]).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('ToastStack — remediation (#6420)', () => {
  const renderToast = (remediation?: Toast['remediation']) => {
    sharedStore = makeStoreWithToast({
      id: 't1',
      kind: 'error',
      message: 'Chapter 3 failed',
      createdAt: Date.now(),
      remediation,
    });
    return render(
      <Provider store={sharedStore}>
        <ToastStack />
      </Provider>,
    );
  };

  it('shows the "What to do:" line and a More help link', () => {
    const { container } = renderToast({
      text: 'Restart the voice engine.',
      errorCode: 'recycle-storm',
    });
    expect(screen.getByText('What to do:')).toBeTruthy();
    expect(container.textContent).toContain('What to do: Restart the voice engine.');
    expect(screen.getByRole('link', { name: 'More help' }).getAttribute('href')).toBe(
      '#/help?code=recycle-storm',
    );
  });

  it('shows no link for an unknown code', () => {
    renderToast({ text: 'Retry the chapter.', errorCode: 'unknown' });
    expect(screen.getByText('What to do:')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows neither on a plain toast', () => {
    renderToast();
    expect(screen.queryByText('What to do:')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
