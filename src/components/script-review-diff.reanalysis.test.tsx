/* #7130 -- an analysis gives a chapter other lines. The server takes that chapter's saved
   script-review suggestions out of its list; the page's own copy, and an open review window, must
   follow in the same step as the lines. Real reducers, cast gate and window; only the API is a stub. */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { uiSlice, uiActions } from '../store/ui-slice';
import { manuscriptSlice, manuscriptActions } from '../store/manuscript-slice';
import { castSlice, castActions } from '../store/cast-slice';
import { chaptersSlice } from '../store/chapters-slice';
import { analysisSlice, analysisActions } from '../store/analysis-slice';
import { bookBusySlice } from '../store/book-busy-slice';
import { bookMetaSlice } from '../store/book-meta-slice';
import { changeLogSlice } from '../store/change-log-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { scriptReviewSlice, scriptReviewActions } from '../store/script-review-slice';
import { persistenceMiddleware } from '../store/persistence-middleware';
import { castGateMiddleware, selectCastReadOnly } from '../store/cast-gate';
import { resetBookSlices } from '../store/reset-book-slices';
import { hydrateScriptReview } from '../store/script-review-thunk';
import { api } from '../lib/api';
import { ScriptReviewDiff } from './script-review-diff';

const line = (chapterId: number, text: string) => ({ id: 1, chapterId, text, characterId: 'narr' });
const OLD = [1, 2].map((c) => line(c, `um Old ${c}.`));
const NEW = [OLD[0]!, line(2, 'A different line.')];
const strip = (chapterId: number) => ({
  id: 1,
  op: 'strip_tag',
  newText: `Old ${chapterId}.`,
  rationale: 'tag',
});

/* The server: its lines, its saved list, its running jobs. */
let lines: typeof OLD;
let saved: Record<string, { version: number; ops: object[]; selected: Record<string, boolean> }>;
let busy: string[];

const bookState = (bookId: string) => ({
  state: { bookId, manuscriptId: `m-${bookId}`, title: bookId, chapters: [] },
  cast: { characters: [{ id: 'narr', name: 'Narrator', role: 'narrator', color: 'narrator' }] },
  manuscriptEdits: { sentences: structuredClone(lines) },
});

beforeEach(() => {
  lines = OLD;
  busy = [];
  saved = {
    1: { version: 1, ops: [strip(1)], selected: {} },
    2: { version: 2, ops: [strip(2)], selected: {} },
  };
  vi.spyOn(api, 'getBookBusy').mockImplementation(async () => busy as never);
  vi.spyOn(api, 'getBookState').mockImplementation(async (id) => bookState(id) as never);
  vi.spyOn(api, 'putBookState').mockResolvedValue({} as never);
  vi.spyOn(api, 'getScriptReviewState').mockImplementation(
    async () => ({ kind: 'ledger', entries: structuredClone(saved) }) as never,
  );
  vi.spyOn(api, 'resolveScriptReviewOps').mockResolvedValue({ ok: true } as never);
  vi.spyOn(api, 'createCharacter').mockResolvedValue({ character: { id: 'ferra', name: 'Ferra' } } as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeStore() {
  return configureStore({
    reducer: {
      loadedBook: loadedBookSlice.reducer,
      ui: uiSlice.reducer,
      cast: castSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      chapters: chaptersSlice.reducer,
      analysis: analysisSlice.reducer,
      bookBusy: bookBusySlice.reducer,
      notifications: notificationsSlice.reducer,
      changeLog: changeLogSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      scriptReview: scriptReviewSlice.reducer,
    },
    middleware: (gd) =>
      gd({ serializableCheck: false, immutableCheck: false }).concat(persistenceMiddleware, castGateMiddleware),
  });
}
type Store = ReturnType<typeof makeStore>;

/** What the page does on opening a book: name it, then load its lines and cast. */
function load(store: Store, bookId: string) {
  store.dispatch(uiActions.openBook({ id: bookId, status: 'voices_pending' }));
  resetBookSlices(store.dispatch, bookId);
  const b = bookState(bookId);
  store.dispatch(castActions.hydrateCharacters(b.cast.characters as never));
  store.dispatch(
    manuscriptActions.hydrateFromBookState({
      state: b.state as never,
      sentences: b.manuscriptEdits.sentences as never,
      wordCount: null,
      format: null,
    }),
  );
}
const readSaved = (store: Store, bookId: string) =>
  hydrateScriptReview(bookId, {
    dispatch: store.dispatch as never,
    getState: store.getState as never,
    subscribe: store.subscribe,
  });
async function page(window_ = true) {
  const store = makeStore();
  load(store, 'A');
  await readSaved(store, 'A');
  if (window_) {
    render(
      <Provider store={store}>
        <ScriptReviewDiff bookId="A" />
      </Provider>,
    );
  }
  return store;
}

/** Another tab, or a run this page attached to after a reload: only the era says it is there. */
const begins = {
  'this page': (store: Store) =>
    store.dispatch(
      analysisActions.setActiveStream({
        bookId: 'A',
        manuscriptId: 'm-A',
        phaseId: 1,
        phaseLabel: 'Attributing',
        phaseProgress: 0,
        remainingMs: null,
        lastTickAt: 0,
        state: 'running',
      } as never),
    ),
  'another tab': (store: Store) => store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' })),
};
/** Chapter 2 is analysed again, and the page reads the book once the run is over. */
async function reanalyse(store: Store, by: keyof typeof begins = 'this page') {
  await act(async () => {
    busy = ['analysis'];
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    begins[by](store);
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(selectCastReadOnly(store.getState() as never, 'A')).toBe(true);
  lines = NEW;
  delete saved[2];
  await act(async () => {
    busy = [];
    store.dispatch(analysisActions.clearActiveStream());
    store.dispatch(bookBusySlice.actions.setBusy({ bookId: 'A', kinds: [] } as never));
  });
  await waitFor(() => expect(selectCastReadOnly(store.getState() as never, 'A')).toBe(false), { timeout: 15_000 });
}

const texts = (store: Store) => store.getState().manuscript.sentences.map((s) => s.text);
const offered = (store: Store, bookId = 'A') =>
  (store.getState().scriptReview.byBook[bookId]?.ops ?? []).map((o) => o.chapterId);
const toasts = (store: Store) => store.getState().notifications.toasts.map((t) => t.message);

describe('the page after an analysis gave chapter 2 other lines (#7130)', () => {
  it.each(Object.keys(begins) as Array<keyof typeof begins>)(
    'run by %s: the open window loses the suggestions of chapter 2 only, says so, and Apply leaves the new line alone',
    async (by) => {
      const store = await page();
      store.dispatch(scriptReviewActions.toggleOp({ bookId: 'A', key: '1:1:strip_tag' }));
      expect(offered(store)).toEqual([1, 2]);
      await reanalyse(store, by);

      expect(texts(store)).toEqual(['um Old 1.', 'A different line.']);
      expect(offered(store)).toEqual([1]);
      expect(store.getState().scriptReview.byBook.A?.selected).toEqual({ '1:1:strip_tag': false });
      expect(toasts(store)).toContain(
        '1 script-review suggestion was removed: the book was analysed, and its saved list does not hold it. Review the script again to get new ones.',
      );

      act(() => void store.dispatch(scriptReviewActions.toggleOp({ bookId: 'A', key: '1:1:strip_tag' })));
      fireEvent.click(screen.getByTestId('apply-button'));
      await waitFor(() => expect(api.resolveScriptReviewOps).toHaveBeenCalled());
      expect(texts(store)).toEqual(['Old 1.', 'A different line.']);
    },
    30_000,
  );

  it('a closed window stays closed', async () => {
    const store = await page(false);
    store.dispatch(scriptReviewActions.hideReview({ bookId: 'A' }));
    await reanalyse(store);
    expect(offered(store)).toEqual([1]);
    expect(store.getState().scriptReview.byBook.A?.visible).toBe(false);
  }, 30_000);

  it('a saved list that cannot be read: nothing is offered, and the page says it was not loaded', async () => {
    const store = await page();
    vi.mocked(api.getScriptReviewState).mockRejectedValue(new Error('offline'));
    await reanalyse(store);
    expect(offered(store)).toEqual([]);
    expect(toasts(store).join()).toMatch(/Couldn’t load pending script-review suggestions/);
  }, 30_000);

  it('a page with no suggestions does not ask for the list', async () => {
    saved = {};
    const store = await page(false);
    vi.mocked(api.getScriptReviewState).mockClear();
    await reanalyse(store);
    expect(api.getScriptReviewState).not.toHaveBeenCalled();
    expect(toasts(store)).toEqual([]);
  }, 30_000);

  /** Chapter 1 keeps a suggestion, not ticked, so the window itself stays open. */
  const askNewSpeaker = async () => {
    saved[1] = { version: 1, ops: [strip(1)], selected: { '1:1:strip_tag': false } };
    saved[2] = {
      version: 2,
      ops: [{ id: 1, op: 'reattribute', proposed: { name: 'Ferra' }, rationale: 'voice' }],
      selected: { '2:1:reattribute': true },
    };
    const store = await page();
    fireEvent.click(screen.getByTestId('apply-button'));
    expect(screen.getByTestId('confirm-reattribute')).toBeInTheDocument();
    return store;
  };
  const speakers = (store: Store) => store.getState().manuscript.sentences.map((s) => s.characterId);

  it('the new-speaker question closes when an analysis begins', async () => {
    const store = await askNewSpeaker();
    await reanalyse(store);
    expect(offered(store)).toEqual([1]);
    expect(screen.getByTestId('apply-button')).toBeInTheDocument();
    expect(screen.queryByTestId('confirm-reattribute')).toBeNull();
    expect(speakers(store)).toEqual(['narr', 'narr']);
  }, 30_000);

  it('a speaker created while an analysis came and went is not given the new line', async () => {
    const store = await askNewSpeaker();
    let created!: (v: never) => void;
    vi.mocked(api.createCharacter).mockReturnValue(new Promise((r) => (created = r)) as never);
    fireEvent.click(screen.getByRole('button', { name: /^create/i }));
    await waitFor(() => expect(api.createCharacter).toHaveBeenCalled());
    await reanalyse(store);
    await act(async () => created({ character: { id: 'ferra', name: 'Ferra' } } as never));
    expect(speakers(store)).toEqual(['narr', 'narr']);
    expect(api.resolveScriptReviewOps).not.toHaveBeenCalled();
  }, 30_000);
});

describe('coming back to a book (#7130)', () => {
  it('analysed while another book was open: the copy from the earlier visit is not used', async () => {
    const store = await page(false);
    load(store, 'B');
    lines = NEW;
    saved = {};
    load(store, 'A');
    await readSaved(store, 'A');
    expect(offered(store)).toEqual([]);
  });

  it('the list is read again when the lines came after it', async () => {
    const store = makeStore();
    const reading = readSaved(store, 'A');
    await vi.waitFor(() => expect(api.getScriptReviewState).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    lines = NEW;
    delete saved[2];
    load(store, 'A');
    await reading;
    expect(offered(store)).toEqual([1]);
  });
});
