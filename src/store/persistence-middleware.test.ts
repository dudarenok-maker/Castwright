// Pairs with docs/features/archive/27-book-state-persistence.md

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';

const { putBookState } = vi.hoisted(() => ({
  putBookState: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/api', () => ({ api: { putBookState } }));

import {
  persistenceMiddleware,
  flushBookPersistence,
  hasFailedChapterChange,
  dropRetainedSaves,
  beginFullRead,
  learnSliceRevisions,
  noteFailedChapterChange,
  landedFieldsSince,
  castWrittenSince,
  savedTitleOf,
  PERSISTED_ACTION_TYPES,
  type BookFlushOutcome,
} from './persistence-middleware';
import { castSlice, castActions } from './cast-slice';
import { changeLogSlice } from './change-log-slice';
import { createBookStateDisk } from '../test/book-state-disk';
import type { Character, LibraryBook, SliceRevision } from '../lib/types';
import { manuscriptSlice, manuscriptActions } from './manuscript-slice';
import { uiSlice } from './ui-slice';
import { notificationsSlice } from './notifications-slice';
import { bookMetaSlice, bookMetaActions, selectEffectiveMeta } from './book-meta-slice';
import { librarySlice, libraryActions } from './library-slice';

function makeStore(state: Record<string, unknown>) {
  return {
    getState: () => state,
    dispatch: vi.fn(),
  } as unknown as Parameters<typeof persistenceMiddleware>[0];
}

const baseState = (overrides: Record<string, unknown> = {}) => ({
  ui: { stage: { bookId: 'book-1' } },
  cast: { characters: [{ id: 'halloran' }] },
  manuscript: { sentences: [] },
  changeLog: { events: [] },
  bookMeta: { draft: null, saved: {} },
  ...overrides,
});

const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
};

/* A persistent rejection, capped (review catalogue 28): past `cap` sends the
   mock answers a 200 instead. A 4xx is never re-sent and a 5xx gives up after
   four sends, so a correct engine never reaches the cap; a mutant that loops on
   the rejection then fails its assertions rather than hanging the whole file. */
const rejectCapped = (err: Error, cap = 6) => {
  let sends = 0;
  putBookState.mockImplementation(() => {
    sends += 1;
    return sends > cap ? Promise.resolve(undefined) : Promise.reject(err);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  /* mockReset (not mockClear): the #3421 retry tests install persistent
     rejections that must not leak into the next test. */
  putBookState.mockReset();
  putBookState.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('persistenceMiddleware — gating', () => {
  it('skips persistence when stage has no bookId', async () => {
    const state = baseState({ ui: { stage: {} } });
    const next = vi.fn((x) => x);
    persistenceMiddleware(makeStore(state))(next)({ type: 'cast/setCharacters' });
    await advance(1000);
    expect(putBookState).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('passes through unrelated action types without firing a PUT', async () => {
    const next = vi.fn((x) => x);
    persistenceMiddleware(makeStore(baseState()))(next)({ type: 'something/unrelated' });
    await advance(1000);
    expect(putBookState).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('ignores actions without a type property', async () => {
    const next = vi.fn((x) => x);
    persistenceMiddleware(makeStore(baseState()))(next)({} as { type?: string });
    await advance(1000);
    expect(putBookState).not.toHaveBeenCalled();
  });

});

describe('persistenceMiddleware — debounce', () => {
  it('PUTs once after 500ms for a curated action', async () => {
    const next = vi.fn((x) => x);
    const mw = persistenceMiddleware(makeStore(baseState()))(next);

    mw({ type: 'cast/setCharacters' });
    await advance(499);
    expect(putBookState).not.toHaveBeenCalled();

    await advance(1);
    expect(putBookState).toHaveBeenCalledOnce();
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'cast',
      patch: { characters: [{ id: 'halloran' }] },
    });
  });

  it('honors a user-tuned autosave debounce from the settings slice (fe-2)', async () => {
    const next = vi.fn((x) => x);
    /* settings.autosaveDebounceMs = 2000 → the write must wait 2s, not 500ms. */
    const state = baseState({ settings: { autosaveDebounceMs: 2000 } });
    const mw = persistenceMiddleware(makeStore(state))(next);

    mw({ type: 'cast/setCharacters' });
    await advance(500);
    expect(putBookState).not.toHaveBeenCalled(); // would have fired at the old default

    await advance(1500);
    expect(putBookState).toHaveBeenCalledOnce();
  });

  it('coalesces multiple rapid actions within the debounce window into one PUT', async () => {
    const next = vi.fn((x) => x);
    const mw = persistenceMiddleware(makeStore(baseState()))(next);

    mw({ type: 'cast/setCharacters' });
    await advance(200);
    mw({ type: 'cast/updateCharacter' });
    await advance(200);
    mw({ type: 'cast/lockVoice' });
    await advance(500);

    expect(putBookState).toHaveBeenCalledOnce();
    expect(putBookState).toHaveBeenCalledWith('book-1', expect.objectContaining({ slice: 'cast' }));
  });

  it('debounces independently per slice', async () => {
    const next = vi.fn((x) => x);
    const mw = persistenceMiddleware(makeStore(baseState()))(next);

    mw({ type: 'cast/setCharacters' });
    mw({ type: 'manuscript/splitSentence' });
    mw({ type: 'changeLog/appendLogEvent' });
    mw({ type: 'ui/confirmCast' });

    await advance(500);

    const slices = putBookState.mock.calls
      .map(([, body]) => (body as { slice: string }).slice)
      .sort();
    expect(slices).toEqual(['cast', 'changeLog', 'manuscript', 'state']);
  });
});

describe('persistenceMiddleware — payload shape', () => {
  it('sends the cast.characters patch for cast actions', async () => {
    const next = vi.fn((x) => x);
    const state = baseState({ cast: { characters: [{ id: 'x' }, { id: 'y' }] } });
    persistenceMiddleware(makeStore(state))(next)({ type: 'cast/applyVoiceMatches' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'cast',
      patch: { characters: [{ id: 'x' }, { id: 'y' }] },
    });
  });

  it('persists a manual continuity link (applyManualMatch) the same as auto-reuse', async () => {
    /* link-prior stamps matchedFrom/voiceId on the source character; without
       this persist the matchedFrom lived only in redux and reverted on
       reload, so the Reused badge + merge-picker suppression silently broke. */
    const next = vi.fn((x) => x);
    const state = baseState({ cast: { characters: [{ id: 'wren', matchedFrom: { bookId: 'b0' } }] } });
    persistenceMiddleware(makeStore(state))(next)({ type: 'cast/applyManualMatch' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'cast',
      patch: { characters: [{ id: 'wren', matchedFrom: { bookId: 'b0' } }] },
    });
  });

  it('persists the full cast on applyAddAlias so the alias is the authoritative last write', async () => {
    const next = vi.fn((x) => x);
    const state = baseState({ cast: { characters: [{ id: 'castor', aliases: ['Castor'] }] } });
    persistenceMiddleware(makeStore(state))(next)({ type: 'cast/applyAddAlias' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'cast',
      patch: { characters: [{ id: 'castor', aliases: ['Castor'] }] },
    });
  });

  it('persists the full cast on applyRepointAlias so the moved alias is the authoritative last write', async () => {
    const next = vi.fn((x) => x);
    const state = baseState({
      cast: { characters: [{ id: 'egor', aliases: [] }, { id: 'anton', aliases: ['Я'] }] },
    });
    persistenceMiddleware(makeStore(state))(next)({ type: 'cast/applyRepointAlias' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'cast',
      patch: { characters: [{ id: 'egor', aliases: [] }, { id: 'anton', aliases: ['Я'] }] },
    });
  });

  it('fs-58 batch ordering: mergedAwayKeys survives a subsequent setSentenceText in the same debounce window', async () => {
    /* Regression guard for the Task-2b correctness gap: when an Apply batch
       dispatches mergeSentences then setSentenceText, the later action was the
       last writer of pending['manuscript'], so the flush sent only { sentences }
       and the tombstone was silently dropped — causing a re-analysis to
       resurrect the merged-away id on reload.
       Both actions must land the same tombstone in the final PUT patch. */
    const next = vi.fn((x) => x);
    const state = baseState({
      manuscript: {
        sentences: [{ id: 1, chapterId: 1, text: 'Corrected text.' }],
        mergedAwayKeys: ['1:2'],
      },
    });
    const mw = persistenceMiddleware(makeStore(state))(next);

    mw({ type: 'manuscript/mergeSentences' });
    mw({ type: 'manuscript/setSentenceText' });
    await advance(500);

    expect(putBookState).toHaveBeenCalledOnce();
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'manuscript',
      patch: expect.objectContaining({ mergedAwayKeys: ['1:2'] }),
    });
  });

  it('sends castConfirmed=true for ui/confirmCast (slice="state")', async () => {
    const next = vi.fn((x) => x);
    persistenceMiddleware(makeStore(baseState()))(next)({ type: 'ui/confirmCast' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'state',
      patch: { castConfirmed: true },
    });
  });

  /* #3784 review pass 9 — only the fields typed since the last accepted save
     (the commit snapshot's draft), with their committed values. */
  it('sends only the typed book-meta fields for bookMeta/commitDraft (slice="state")', async () => {
    const next = vi.fn((x) => x);
    const state = baseState({
      bookMeta: {
        draft: null,
        saved: {
          'book-1': {
            title: 'Renamed',
            author: 'Marin Vale',
            series: 'NCT · Book 2',
            narratorCredit: 'Anders Vale',
            genre: 'Literary fiction',
            publicationDate: '2026-05-09',
          },
        },
        lastCommitted: {
          'book-1': { saved: { title: 'Old', series: '' }, draft: { title: 'Renamed', series: 'NCT · Book 2' } },
        },
      },
    });
    persistenceMiddleware(makeStore(state))(next)({ type: 'bookMeta/commitDraft' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'state',
      patch: { title: 'Renamed', series: 'NCT · Book 2' },
    });
  });

  it('sends nothing for a bookMeta/commitDraft with no typed fields', async () => {
    const next = vi.fn((x) => x);
    const state = baseState({ bookMeta: { draft: null, saved: { 'book-1': { title: 'Renamed' } } } });
    persistenceMiddleware(makeStore(state))(next)({ type: 'bookMeta/commitDraft' });
    await advance(500);
    expect(putBookState).not.toHaveBeenCalled();
  });

  it('fs-58 Unit B — dispatching setSentenceExcluded triggers a manuscript PUT', async () => {
    /* B1 correctness guard: the exclude flag must survive reload.
       Without a PERSIST_RULES entry the flag would be silently lost on
       the next page refresh and the excluded sentence would get synthesised. */
    const next = vi.fn((x) => x);
    const state = baseState({
      manuscript: {
        sentences: [{ id: 1, chapterId: 1, text: 'p. 42', excludeFromSynthesis: true }],
        mergedAwayKeys: [],
      },
    });
    persistenceMiddleware(makeStore(state))(next)({ type: 'manuscript/setSentenceExcluded' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'manuscript',
      patch: {
        sentences: [{ id: 1, chapterId: 1, text: 'p. 42', excludeFromSynthesis: true }],
        mergedAwayKeys: [],
      },
    });
  });

  it('2026-07-01 — dispatching promoteSentenceToTitle triggers a manuscript PUT with the tombstone', async () => {
    /* Without a PERSIST_RULES entry the promoted-away sentence would
       resurface on the next page load even though the chapter title
       already changed via the (separately-persisted) rename endpoint. */
    const next = vi.fn((x) => x);
    const state = baseState({
      manuscript: {
        sentences: [{ id: 2, chapterId: 3, text: 'You brought home a puppy.' }],
        mergedAwayKeys: ['3:1'],
      },
    });
    persistenceMiddleware(makeStore(state))(next)({ type: 'manuscript/promoteSentenceToTitle' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'manuscript',
      patch: {
        sentences: [{ id: 2, chapterId: 3, text: 'You brought home a puppy.' }],
        mergedAwayKeys: ['3:1'],
      },
    });
  });
});

describe('persistenceMiddleware — per-book debounce isolation (#3395 pass 4, S4)', () => {
  /* Repro 2 (cast): rename a character on book A → open book B within the
     debounce window (every full hydrate re-sends cast.json via
     cast/setCharacters) → before the fix, only B's cast PUT fired and A's
     rename was never saved. */
  it('does not drop book A\'s queued cast write when opening book B re-sends cast/setCharacters within the debounce window', async () => {
    const state: Record<string, unknown> = baseState({ cast: { characters: [{ id: 'bob', name: 'Bob (renamed)' }] } });
    const next = vi.fn((x) => x);
    const mw = persistenceMiddleware(makeStore(state))(next);

    // Book A: rename schedules A's debounced cast write.
    mw({ type: 'cast/renameCharacter' });

    // Within the debounce window, the user opens book B; the full hydrate
    // re-sends cast.json for B via cast/setCharacters.
    await advance(200);
    state.ui = { stage: { bookId: 'book-2' } };
    state.cast = { characters: [{ id: 'alice' }] };
    mw({ type: 'cast/setCharacters' });

    await advance(500);

    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'cast',
      patch: { characters: [{ id: 'bob', name: 'Bob (renamed)' }] },
    });
    expect(putBookState).toHaveBeenCalledWith('book-2', {
      slice: 'cast',
      patch: { characters: [{ id: 'alice' }] },
    });
    // No cross-contamination: book-2's PUT must never carry book-1's rename.
    expect(putBookState).not.toHaveBeenCalledWith(
      'book-2',
      expect.objectContaining({ patch: expect.objectContaining({ characters: [{ id: 'bob', name: 'Bob (renamed)' }] }) }),
    );
  });
});

describe('persistenceMiddleware — leaving a book flushes, and a re-read can await, its writes (#3395 pass 4, S3)', () => {
  it('flushes the left book\'s queued write the moment scope moves away, not at the end of the debounce', async () => {
    const state: Record<string, unknown> = baseState();
    const next = vi.fn((x) => x);
    const mw = persistenceMiddleware(makeStore(state))(next);

    mw({ type: 'cast/setCharacters' });
    await advance(50);
    expect(putBookState).not.toHaveBeenCalled();

    /* goHome: the stage no longer names a book. */
    state.ui = { stage: {} };
    mw({ type: 'ui/goHome' });
    await advance(0);
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(putBookState).toHaveBeenCalledWith('book-1', expect.objectContaining({ slice: 'cast' }));

    /* The timer it replaced must not fire a second PUT later. */
    await advance(1000);
    expect(putBookState).toHaveBeenCalledTimes(1);
  });

  it('flushBookPersistence resolves only after that book\'s in-flight PUT settles, and returns null when nothing is pending', async () => {
    let resolvePut: () => void = () => {};
    putBookState.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePut = resolve;
        }),
    );
    const state: Record<string, unknown> = baseState();
    const next = vi.fn((x) => x);
    const mw = persistenceMiddleware(makeStore(state))(next);

    expect(mw(flushBookPersistence('book-1'))).toBeNull();

    mw({ type: 'cast/setCharacters' });
    /* A queued (not yet sent) write is sent now, and awaited. */
    const waited = mw(flushBookPersistence('book-1')) as unknown as Promise<void>;
    expect(putBookState).toHaveBeenCalledTimes(1);
    let settled = false;
    void waited.then(() => {
      settled = true;
    });
    await advance(10);
    expect(settled).toBe(false);

    resolvePut();
    await advance(0);
    expect(settled).toBe(true);
    expect(mw(flushBookPersistence('book-1'))).toBeNull();
  });

  it('flushBookPersistence never rejects when the PUT keeps failing: it resolves with the failed slice (#3421)', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const state: Record<string, unknown> = baseState();
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const order: string[] = [];
    (store.dispatch as ReturnType<typeof vi.fn>).mockImplementation((a: { type: string }) => {
      if (a.type === 'notifications/pushToast') order.push('toast');
    });

    mw({ type: 'cast/setCharacters' });
    const waited = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    void waited.then(() => order.push('resolved'));
    expect(putBookState).toHaveBeenCalledTimes(1);
    await advance(1000);
    expect(putBookState).toHaveBeenCalledTimes(2);
    await advance(2000);
    expect(putBookState).toHaveBeenCalledTimes(3);
    await advance(4000);
    expect(putBookState).toHaveBeenCalledTimes(4);
    await advance(20000);
    expect(putBookState).toHaveBeenCalledTimes(4);

    await expect(waited).resolves.toEqual({ failedSlices: ['cast'] });
    const toast = (store.dispatch as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .find((a) => a.type === 'notifications/pushToast');
    expect(toast.payload).toEqual(
      expect.objectContaining({ kind: 'error', dedupeKey: 'book-persist-failed:book-1' }),
    );
    expect(order).toEqual(['toast', 'resolved']);
    err.mockRestore();
  });

  it('re-sends a transient failure with the captured patch, and the flush waits for it (#3421)', async () => {
    putBookState.mockRejectedValueOnce(new Error('Book state PUT failed (503): down'));
    const state: Record<string, unknown> = baseState();
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    /* Leaving the book sends the write at once; then the roster changes. */
    state.ui = { stage: {} };
    mw({ type: 'ui/goHome' });
    state.cast = { characters: [{ id: 'someone-else' }] };
    await advance(0);
    expect(putBookState).toHaveBeenCalledTimes(1);

    const waited = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    let settled = false;
    void waited.then(() => {
      settled = true;
    });
    await advance(999);
    expect(settled).toBe(false);
    expect(putBookState).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(putBookState).toHaveBeenCalledTimes(2);
    expect(putBookState.mock.calls[1]).toEqual(putBookState.mock.calls[0]);
    expect(putBookState.mock.calls[1][1].patch).toEqual({ characters: [{ id: 'halloran' }] });
    await expect(waited).resolves.toEqual({ failedSlices: [] });
    expect(
      (store.dispatch as ReturnType<typeof vi.fn>).mock.calls.some(
        (c) => c[0]?.type === 'notifications/pushToast',
      ),
    ).toBe(false);
    err.mockRestore();
  });

  it('does not re-send a 4xx refusal (#3421)', async () => {
    putBookState.mockRejectedValueOnce(new Error('Book state PUT failed (409): refused'));
    const state: Record<string, unknown> = baseState();
    const mw = persistenceMiddleware(makeStore(state))(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    const waited = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(0);
    await expect(waited).resolves.toEqual({ failedSlices: ['cast'] });
    await advance(20000);
    expect(putBookState).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('the given-up toast names the book by title even though another book is open by then (#3421 F3)', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const state: Record<string, unknown> = baseState({
      bookMeta: { draft: null, saved: { 'book-1': { title: 'The Northern Star' } } },
    });
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    /* Leaving the book sends the write; the user opens another before it gives up. */
    state.ui = { stage: { bookId: 'book-2' } };
    mw({ type: 'ui/openBook' });
    await advance(20000);

    const toast = (store.dispatch as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .find((a) => a.payload?.dedupeKey === 'book-persist-failed:book-1');
    expect(toast.payload.message).toContain('"The Northern Star"');
    err.mockRestore();
  });

  it('a 4xx refusal on a slice with no failure handler raises no generic save toast (#3421 F3)', async () => {
    rejectCapped(new Error('Book state PUT failed (409): refused'));
    const state: Record<string, unknown> = baseState();
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    const waited = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(20000);
    await expect(waited).resolves.toEqual({ failedSlices: ['cast'] });
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(
      (store.dispatch as ReturnType<typeof vi.fn>).mock.calls.some(
        (c) => c[0]?.payload?.dedupeKey === 'book-persist-failed:book-1',
      ),
    ).toBe(false);
    err.mockRestore();
  });

  it('a newer write made during a backoff rides the scheduled retry (#3421, OD-C1)', async () => {
    putBookState.mockRejectedValueOnce(new Error('Book state PUT failed (503): down'));
    const state: Record<string, unknown> = baseState();
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    const waited = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(0);
    expect(putBookState).toHaveBeenCalledTimes(1);

    /* During the backoff, the user edits again. */
    state.cast = { characters: [{ id: 'newer' }] };
    mw({ type: 'cast/setCharacters' });
    await vi.runAllTimersAsync();
    await waited;

    const patches = putBookState.mock.calls.map((c) => c[1].patch);
    expect(patches).toEqual([{ characters: [{ id: 'halloran' }] }, { characters: [{ id: 'newer' }] }]);
    expect(
      (store.dispatch as ReturnType<typeof vi.fn>).mock.calls.some(
        (c) => c[0]?.payload?.dedupeKey === 'book-persist-failed:book-1',
      ),
    ).toBe(false);
    err.mockRestore();
  });
});

describe('persistenceMiddleware — error handling', () => {
  it('logs but does not rethrow when api.putBookState rejects', async () => {
    putBookState.mockRejectedValueOnce(new Error('boom'));
    const next = vi.fn((x) => x);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    persistenceMiddleware(makeStore(baseState()))(next)({ type: 'cast/setCharacters' });
    await advance(500);
    // Let the rejected promise settle.
    await vi.runAllTimersAsync();

    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

/* #1676(c) — the two tests above use the lightweight fake-store harness
   (getState/dispatch mocks) that this file already defines; it can't be
   reused for the toast assertions below because pushToast needs to run
   through a REAL notifications reducer to land in state.notifications.toasts.
   makeReduxStore wires the actual manuscript/ui/notifications reducers plus
   the middleware under test, with a preloaded 'ready' ui.stage so
   bookIdFromState resolves a bookId (otherwise the middleware early-returns
   and every assertion below would pass vacuously). */
function makeReduxStore() {
  return configureStore({
    reducer: {
      manuscript: manuscriptSlice.reducer,
      ui: uiSlice.reducer,
      notifications: notificationsSlice.reducer,
      cast: (s: unknown = { characters: [] }) => s,
      revisions: (s: unknown = {}) => s,
      changeLog: (s: unknown = { events: [] }) => s,
      bookMeta: (s: unknown = { saved: {} }) => s,
    } as never,
    preloadedState: {
      ui: { stage: { kind: 'ready', bookId: 'b1', view: 'cast', currentChapterId: 3, openProfileId: null } },
    } as never,
    middleware: (gDM) => gDM().concat(persistenceMiddleware),
  });
}

describe('detected-instruct persistence (#3435)', () => {
  it('the prosody second pass (applyDetectedInstruct) PUTs the instruction with no later edit', async () => {
    const store = configureStore({
      reducer: {
        manuscript: manuscriptSlice.reducer,
        ui: uiSlice.reducer,
        notifications: notificationsSlice.reducer,
        cast: (s: unknown = { characters: [] }) => s,
        revisions: (s: unknown = {}) => s,
        changeLog: (s: unknown = { events: [] }) => s,
        bookMeta: (s: unknown = { saved: {} }) => s,
      } as never,
      preloadedState: {
        ui: { stage: { kind: 'ready', bookId: 'b1', view: 'cast', currentChapterId: 3, openProfileId: null } },
        manuscript: {
          sentences: [{ id: 1, chapterId: 3, text: 'Hello.', characterId: 'narrator' }],
          mergedAwayKeys: [],
        },
      } as never,
      middleware: (gDM) => gDM().concat(persistenceMiddleware),
    });
    store.dispatch(
      manuscriptActions.applyDetectedInstruct({
        chapterId: 3,
        annotations: [{ sentenceId: 1, instruct: 'whispering, urgent' }],
      }),
    );
    await vi.runAllTimersAsync();
    expect(putBookState).toHaveBeenCalledTimes(1);
    const [bookId, body] = putBookState.mock.calls[0] as [
      string,
      { slice: string; patch: { sentences: Array<{ instruct?: string }> } },
    ];
    expect(bookId).toBe('b1');
    expect(body.slice).toBe('manuscript');
    expect(body.patch.sentences[0].instruct).toBe('whispering, urgent');
  });
});

describe('bulk-reassign persistence', () => {
  it('flushes the full {sentences, mergedAwayKeys} patch for setSentencesCharacterBulk', async () => {
    const store = makeReduxStore();
    store.dispatch(
      manuscriptActions.setSentencesCharacterBulk({
        keys: [{ chapterId: 1, sentenceId: 1 }],
        characterId: 'narrator',
        targetLabel: 'Narrator',
      }),
    );
    await vi.runAllTimersAsync();
    expect(putBookState).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({
        slice: 'manuscript',
        patch: expect.objectContaining({ sentences: expect.any(Array), mergedAwayKeys: expect.any(Array) }),
      }),
    );
  });

  it('surfaces an error toast when a bulk apply PUT fails', async () => {
    putBookState.mockRejectedValue(new Error('net'));
    const store = makeReduxStore();
    store.dispatch(
      manuscriptActions.setSentencesCharacterBulk({
        keys: [{ chapterId: 1, sentenceId: 1 }],
        characterId: 'narrator',
        targetLabel: 'Narrator',
      }),
    );
    await vi.runAllTimersAsync();
    const toasts = (store.getState() as { notifications: { toasts: { kind: string }[] } }).notifications.toasts;
    expect(toasts.some((t) => t.kind === 'error')).toBe(true);
  });

  it('surfaces an error toast when an undo PUT fails', async () => {
    putBookState.mockRejectedValue(new Error('net'));
    const store = makeReduxStore();
    store.dispatch(manuscriptActions.undoBulkReassign());
    await vi.runAllTimersAsync();
    const toasts = (store.getState() as { notifications: { toasts: { kind: string }[] } }).notifications.toasts;
    expect(toasts.some((t) => t.kind === 'error')).toBe(true);
  });

  it('a non-bulk manuscript edit PUT failure raises the generic save toast, not the bulk one (scope)', async () => {
    putBookState.mockRejectedValue(new Error('net'));
    const store = makeReduxStore();
    store.dispatch(
      manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId: 1, characterId: 'x' }),
    );
    await vi.runAllTimersAsync();
    const toasts = (store.getState() as { notifications: { toasts: { kind: string; dedupeKey?: string }[] } })
      .notifications.toasts;
    expect(toasts.some((t) => t.dedupeKey === 'bulk-reassign-persist-failed')).toBe(false);
    expect(toasts.some((t) => t.dedupeKey === 'book-persist-failed:b1')).toBe(true);
  });
});
/* #2230 — a refused rename (409) from the Listen-view book-meta editor must
   surface the server's sentence AND roll back the optimistic saved update so
   the header stops showing a title the server rejected. Unlike makeReduxStore
   above (whose bookMeta is a no-op stub), this builder wires the REAL bookMeta
   reducer so setDraftField → commitDraft → rollbackCommitDraft actually mutate
   state. */
function makeBookMetaStore() {
  const meta = {
    title: 'The Northern Star',
    author: 'Marin Vale',
    series: '',
    narratorCredit: 'Anders Vale',
    genre: 'Literary fiction',
    publicationDate: '2026-05-09',
    description: null,
    notes: null,
  };
  return configureStore({
    reducer: {
      bookMeta: bookMetaSlice.reducer,
      ui: uiSlice.reducer,
      notifications: notificationsSlice.reducer,
    } as never,
    preloadedState: {
      ui: { stage: { kind: 'ready', bookId: 'b1', view: 'cast', currentChapterId: 3, openProfileId: null } },
      bookMeta: { draft: null, saved: { b1: meta }, prosodyEnabled: {} },
    } as never,
    middleware: (gDM) => gDM().concat(persistenceMiddleware),
  });
}

describe('bookMeta/commitDraft persist failure (#2230)', () => {
  /* Both refusal modes — analysis-busy and folder path collision — must
     surface the server's OWN sentence (not the bulk-reassign copy) and revert
     the optimistic `saved` while KEEPING the user's typed draft for retry. */
  it.each([
    {
      serverError:
        'Analysis is running for this book. Wait for it to finish before renaming it.',
      probe: 'Analysis is running for this book',
    },
    {
      serverError: 'A book already exists at that Author/Series/Title path.',
      probe: 'already exists at that Author/Series/Title path',
    },
  ])('surfaces the server refusal sentence and reverts title but keeps the draft ($probe)', async ({ serverError, probe }) => {
    putBookState.mockRejectedValueOnce(new Error(`Book state PUT failed (409): ${serverError}`));
    const store = makeBookMetaStore();
    /* Stage + commit a rename exactly as the Listen editor does. */
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Renamed Book' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.runAllTimersAsync();

    const state = store.getState() as {
      notifications: { toasts: { kind: string; message: string; dedupeKey?: string }[] };
      bookMeta: { saved: Record<string, { title: string }>; draft: { title?: string } | null };
    };

    /* Specific server message, book-meta dedupe key — NOT the bulk copy. */
    const toast = state.notifications.toasts.find((t) => t.dedupeKey === 'book-meta-persist-failed');
    expect(toast?.kind).toBe('error');
    expect(toast?.message).toContain(probe);
    expect(toast?.message).not.toContain('Line reassignment');
    /* The api.ts envelope is stripped — only the server's sentence remains. */
    expect(toast?.message).not.toContain('Book state PUT failed');

    /* Persisted `saved` reverts to the last accepted value… */
    expect(state.bookMeta.saved.b1.title).toBe('The Northern Star');
    /* …and the user's typed text survives in the editor for retry. */
    expect(state.bookMeta.draft?.title).toBe('Renamed Book');
  });

  it('rolls the draft back after a transient failure exhausts its retries while the book is still open (#3421)', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Typed for A' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(20000);

    const state = store.getState() as { bookMeta: { saved: Record<string, { title: string }>; draft: { title?: string } | null } };
    expect(state.bookMeta.saved.b1.title).toBe('The Northern Star');
    expect(state.bookMeta.draft?.title).toBe('Typed for A');
    err.mockRestore();
  });

  it("does NOT restore book A's draft over book B when the user switched books during the retry window (#3421 F4)", async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Typed for A' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(1500);
    store.dispatch(uiSlice.actions.goHome());
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(
      bookMetaActions.hydrateFromBookState({
        bookId: 'b2',
        state: { title: 'Book B', author: 'B', series: '', prosodyEnabled: false } as never,
      }),
    );
    await vi.advanceTimersByTimeAsync(20000);

    const s = store.getState() as never;
    expect(selectEffectiveMeta(s, 'b2')?.title).toBe('Book B');
    err.mockRestore();
  });

  it("keeps book A's book-meta save that gave up un-rolled-back after the user left A, and re-sends it on A's next flush (#3421)", async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Typed for A' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(1500);
    store.dispatch(uiSlice.actions.goHome());
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(
      bookMetaActions.hydrateFromBookState({
        bookId: 'b2',
        state: { title: 'Book B', author: 'B', series: '', prosodyEnabled: false } as never,
      }),
    );
    await vi.advanceTimersByTimeAsync(20000);
    expect(selectEffectiveMeta(store.getState() as never, 'b2')?.title).toBe('Book B');

    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    store.dispatch(flushBookPersistence('b1'));
    await vi.advanceTimersByTimeAsync(20000);
    const resent = putBookState.mock.calls.filter(
      ([id, body]) => id === 'b1' && JSON.stringify(body).includes('Typed for A'),
    );
    expect(resent.length).toBeGreaterThan(0);
    err.mockRestore();
  });

  it('clears the rollback snapshot when a kept book-meta save lands, so a later 409 does not restore the pre-save title/author (#3421 N2)', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.setDraftField({ field: 'author', value: 'New Author' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(1500);
    store.dispatch(uiSlice.actions.goHome());
    await vi.advanceTimersByTimeAsync(20000);

    /* The kept save is re-sent on its own by the book's next flush, no hydrate. */
    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'complete' }));
    store.dispatch(flushBookPersistence('b1'));
    await vi.advanceTimersByTimeAsync(20000);
    expect(putBookState).toHaveBeenCalled();

    /* A colliding rename is then refused: the rollback must land on T1, not T0. */
    putBookState.mockReset();
    rejectCapped(new Error('Book state PUT failed (409): A book already exists at that Author/Series/Title path.'));
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Collides' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(20000);

    const saved = (store.getState() as { bookMeta: { saved: Record<string, { title: string; author: string }> } }).bookMeta.saved.b1;
    expect(saved.title).toBe('T1');
    expect(saved.author).toBe('New Author');
    err.mockRestore();
  });

  it('does NOT keep a rolled-back book-meta save for re-send on the next flush (#3421)', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Typed for A' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(20000);

    /* Retries exhausted with b1 still open: the draft is restored, so the user
       re-saves it themselves — the give-up must not also keep the patch. */
    const state = store.getState() as { bookMeta: { draft: { title?: string } | null } };
    expect(state.bookMeta.draft?.title).toBe('Typed for A');
    const sent = putBookState.mock.calls.length;
    expect(sent).toBeGreaterThan(1);

    putBookState.mockResolvedValue(undefined);
    store.dispatch(flushBookPersistence('b1'));
    await vi.advanceTimersByTimeAsync(20000);
    expect(putBookState).toHaveBeenCalledTimes(sent);
    err.mockRestore();
  });

  it('does NOT toast, roll back, or keep a snapshot on a SUCCESSFUL save', async () => {
    putBookState.mockResolvedValue(undefined);
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Persisted Fine' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.runAllTimersAsync();

    const state = store.getState() as {
      notifications: { toasts: unknown[] };
      bookMeta: {
        saved: Record<string, { title: string }>;
        draft: unknown;
        lastCommitted?: Record<string, unknown>;
      };
    };
    /* The optimistic value is now confirmed on disk — no rollback. */
    expect(state.bookMeta.saved.b1.title).toBe('Persisted Fine');
    expect(state.bookMeta.draft).toBeNull();
    expect(state.notifications.toasts).toHaveLength(0);
    /* Success prunes the snapshot so the next save snaps a fresh baseline. */
    expect(state.bookMeta.lastCommitted?.['b1']).toBeUndefined();
  });

  it('a ui/confirmCast in the same window combines with the book-meta commits; a refusal rolls back every committed field and re-sends castConfirmed', async () => {
    /* #3784 (owner decision) — ui/confirmCast and bookMeta/commitDraft share
       the `state` slice and combine in one send, newest value per field, so the
       book-meta handler still owns the send's failure. The rollback baseline
       covers both commits: a refusal restores title AND author, and gives the
       user both typed values back. (Replaces #2230's "confirmCast replaces the
       pending write" test.) Pass 7 (R2) — the castConfirmed that rode along has
       no rollback, so it is not lost with the commit: it goes in a follow-up. */
    putBookState.mockRejectedValueOnce(new Error('Book state PUT failed (409): cast refused'));
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Renamed Book' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    store.dispatch(bookMetaActions.setDraftField({ field: 'author', value: 'New Author' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    store.dispatch({ type: 'ui/confirmCast' } as never);
    await vi.runAllTimersAsync();

    expect(putBookState).toHaveBeenCalledTimes(2);
    expect(putBookState.mock.calls[0][1]).toMatchObject({
      slice: 'state',
      patch: { title: 'Renamed Book', author: 'New Author', castConfirmed: true },
    });
    expect(putBookState.mock.calls[1][1]).toEqual({ slice: 'state', patch: { castConfirmed: true } });

    const state = store.getState() as {
      notifications: { toasts: { dedupeKey?: string }[] };
      bookMeta: {
        saved: Record<string, { title: string; author: string }>;
        draft: { title?: string; author?: string } | null;
      };
    };
    expect(state.notifications.toasts.some((t) => t.dedupeKey === 'book-meta-persist-failed')).toBe(true);
    expect(state.bookMeta.saved.b1).toMatchObject({ title: 'The Northern Star', author: 'Marin Vale' });
    expect(state.bookMeta.draft).toEqual({ title: 'Renamed Book', author: 'New Author' });
  });

  it('does NOT let an older in-flight save prune/roll back over a newer one (#2230 race)', async () => {
    /* Two saves whose debounced PUTs OVERLAP in flight: the older PUT resolving
       after a newer one is scheduled must NOT prune the shared rollback
       snapshot, and the newer PUT's failure must still recover the newest edit.
       A landed save folds its value into the baseline but keeps the field in
       the typed set while a newer value is queued; otherwise the older landing
       would wipe the snapshot the newer save's rollback needs → the newer edit
       was lost. */
    const deferred: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
    putBookState.mockImplementation(
      () =>
        new Promise<unknown>((resolve, reject) => {
          deferred.push({ resolve, reject });
        }),
    );
    const store = makeBookMetaStore();

    /* Save A → the first debounced flush fires and its PUT stays in-flight. */
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Edit A' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(deferred).toHaveLength(1);

    /* Save B before PUT_A resolves → its debounce fires, but it waits behind
       PUT_A: one PUT per (book, slice) in transit (plan 289 pass 7, C2). */
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Edit B' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(deferred).toHaveLength(1);

    /* The OLDER flush (A) succeeds first — it must NOT prune the snapshot that
       the queued newer save (B, sent next) depends on. */
    deferred[0].resolve(undefined);
    await vi.runAllTimersAsync();
    expect(deferred).toHaveLength(2);
    expect((store.getState() as { bookMeta: { lastCommitted?: Record<string, unknown> } }).bookMeta.lastCommitted?.['b1']).toBeDefined();

    /* The NEWER flush (B) now fails — its rollback must still run, restoring the
       newest landed title and preserving the newest edit for retry. */
    deferred[1].reject(new Error('Book state PUT failed (409): analysis is running'));
    await vi.runAllTimersAsync();
    const after = store.getState() as {
      bookMeta: { saved: Record<string, { title: string }>; draft: { title?: string } | null };
    };
    /* Since #3827 the older landing folds `Edit A` into the baseline, so B's
       refusal rolls back to it; the snapshot itself still survives A's landing
       and B's draft is still restored. */
    expect(after.bookMeta.saved.b1.title).toBe('Edit A');
    expect(after.bookMeta.draft?.title).toBe('Edit B');
  });

  type MetaState = {
    notifications: { toasts: { dedupeKey?: string }[] };
    bookMeta: {
      saved: Record<string, { title: string; notes: string | null }>;
      draft: Record<string, string | null> | null;
      lastCommitted?: Record<string, unknown>;
    };
  };

  function deferredPuts() {
    const deferred: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
    const defer = () =>
      new Promise<unknown>((resolve, reject) => {
        deferred.push({ resolve, reject });
      });
    return { deferred, defer };
  }

  it('a refused later commit rolls back to the newest landed value, not the window baseline (#3827)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deferred, defer } = deferredPuts();
    putBookState.mockImplementation(defer);
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(deferred).toHaveLength(1);
    store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'N2' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));

    deferred[0].resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(deferred).toHaveLength(2);
    expect(putBookState.mock.calls[1][1].patch).toEqual({ notes: 'N2' });

    deferred[1].reject(new Error('Book state PUT failed (409): Analysis is running for this book.'));
    await vi.runAllTimersAsync();

    const after = store.getState() as MetaState;
    expect(after.bookMeta.saved.b1.title).toBe('T1');
    expect(after.bookMeta.saved.b1.notes).toBeNull();
    expect(after.bookMeta.draft).toEqual({ notes: 'N2' });
    expect(after.bookMeta.lastCommitted?.['b1']).toBeUndefined();
    expect(after.notifications.toasts.some((t) => t.dedupeKey === 'book-meta-persist-failed')).toBe(true);
    err.mockRestore();
  });

  it('a field that already landed is not sent again by a later commit in the same window (#3827)', async () => {
    const { deferred, defer } = deferredPuts();
    putBookState.mockImplementation(defer);
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(deferred).toHaveLength(1);
    store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'N2' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));

    deferred[0].resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    store.dispatch(bookMetaActions.setDraftField({ field: 'series', value: 'S3' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(500);

    expect(deferred).toHaveLength(2);
    expect(putBookState.mock.calls[1][1]).toEqual({ slice: 'state', patch: { notes: 'N2', series: 'S3' } });
  });

  it('a full read issued before a details PUT landed does not undo the landed value (#3827, C4)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deferred, defer } = deferredPuts();
    putBookState.mockImplementation(defer);
    const store = makeBookMetaStore();
    /* Layout stamps the full read before issuing it. */
    const readSeq = store.dispatch(beginFullRead('b1')) as unknown as number;
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(500);
    store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'N2' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    deferred[0].resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);

    /* The slow read's response carries the pre-T1 disk. */
    const landedFields = store.dispatch(landedFieldsSince('b1', readSeq)) as unknown as string[];
    store.dispatch(
      bookMetaActions.hydrateFromBookState({
        bookId: 'b1',
        state: { title: 'The Northern Star', author: 'Marin Vale', series: '' },
        keepDraft: true,
        landedFields,
      }),
    );
    /* The hydrate itself holds the landed title on screen. */
    expect((store.getState() as MetaState).bookMeta.saved.b1.title).toBe('T1');
    await vi.advanceTimersByTimeAsync(500);
    expect(deferred).toHaveLength(2);
    deferred[1].reject(new Error('Book state PUT failed (409): Analysis is running for this book.'));
    await vi.runAllTimersAsync();

    const after = store.getState() as MetaState;
    expect(after.bookMeta.saved.b1.title).toBe('T1');
    expect(after.bookMeta.draft).toEqual({ notes: 'N2' });
    err.mockRestore();
  });

  it('a commit still in its debounce when a full read lands keeps its value on screen after the 200 (#3827 N1, C0)', async () => {
    const { deferred, defer } = deferredPuts();
    putBookState.mockImplementation(defer);
    const store = makeBookMetaStore();
    const readSeq = store.dispatch(beginFullRead('b1')) as unknown as number;
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));

    /* The read is processed inside the 500 ms debounce: no PUT has been sent. */
    expect(deferred).toHaveLength(0);
    const landedFields = store.dispatch(landedFieldsSince('b1', readSeq)) as unknown as string[];
    store.dispatch(
      bookMetaActions.hydrateFromBookState({
        bookId: 'b1',
        state: { title: 'The Northern Star', author: 'Marin Vale', series: '' },
        keepDraft: true,
        landedFields,
      }),
    );
    expect((store.getState() as MetaState).bookMeta.saved.b1.title).toBe('T1');

    await vi.advanceTimersByTimeAsync(500);
    expect(deferred).toHaveLength(1);
    deferred[0].resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect((store.getState() as MetaState).bookMeta.saved.b1.title).toBe('T1');
  });

  it('a full read processed before the PUT landed shows the landed value once the 200 arrives (#3827 N1)', async () => {
    const { deferred, defer } = deferredPuts();
    putBookState.mockImplementation(defer);
    const store = makeBookMetaStore();
    const readSeq = store.dispatch(beginFullRead('b1')) as unknown as number;
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(deferred).toHaveLength(1);

    const landedFields = store.dispatch(landedFieldsSince('b1', readSeq)) as unknown as string[];
    expect(landedFields).toEqual([]);
    store.dispatch(
      bookMetaActions.hydrateFromBookState({
        bookId: 'b1',
        state: { title: 'The Northern Star', author: 'Marin Vale', series: '' },
        keepDraft: true,
        landedFields,
      }),
    );
    deferred[0].resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect((store.getState() as MetaState).bookMeta.saved.b1.title).toBe('T1');
  });

  it('a give-up while the book is open also rolls back to the newest landed value and keeps nothing (#3827, #3758)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deferred, defer } = deferredPuts();
    putBookState.mockImplementationOnce(defer);
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const store = makeBookMetaStore();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await vi.advanceTimersByTimeAsync(500);
    store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'N2' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));

    deferred[0].resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(8000);

    expect(putBookState).toHaveBeenCalledTimes(5);
    const after = store.getState() as MetaState;
    expect(after.bookMeta.saved.b1.title).toBe('T1');
    expect(after.bookMeta.draft).toEqual({ notes: 'N2' });
    expect(after.bookMeta.lastCommitted?.['b1']).toBeUndefined();

    /* Control: retention is unchanged — the rolled-back save is not kept. */
    expect(store.dispatch(flushBookPersistence('b1') as never)).toBeNull();
    expect(putBookState).toHaveBeenCalledTimes(5);
    err.mockRestore();
  });
});

describe('a given-up save is kept and re-sent on the next flush (#3421)', () => {
  const down = () => new Error('Book state PUT failed (503): down');

  it('(i) re-sends the kept save with no new edit, then has nothing left', async () => {
    putBookState.mockRejectedValue(down());
    const state: Record<string, unknown> = baseState();
    const mw = persistenceMiddleware(makeStore(state))(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    const first = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(7000);
    await expect(first).resolves.toEqual({ failedSlices: ['cast'] });
    expect(putBookState).toHaveBeenCalledTimes(4);

    putBookState.mockResolvedValue(undefined);
    const again = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    expect(putBookState).toHaveBeenCalledTimes(5);
    expect(putBookState.mock.calls[4]).toEqual(putBookState.mock.calls[0]);
    await expect(again).resolves.toEqual({ failedSlices: [] });
    expect(mw(flushBookPersistence('book-1'))).toBeNull();
    err.mockRestore();
  });

  it('(i-b) a debounced save of the book sends the kept save before its own', async () => {
    putBookState.mockRejectedValue(down());
    const state: Record<string, unknown> = baseState();
    const mw = persistenceMiddleware(makeStore(state))(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    const first = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(7000);
    await first;

    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    mw({ type: 'manuscript/setSentenceCharacter' });
    await advance(500);
    expect(putBookState.mock.calls.map((c) => c[1].slice)).toEqual(['cast', 'manuscript']);
    err.mockRestore();
  });

  it('(i-c) two kept slices of one book are each re-sent exactly once', async () => {
    putBookState.mockRejectedValue(down());
    const state: Record<string, unknown> = baseState();
    const mw = persistenceMiddleware(makeStore(state))(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'manuscript/setSentenceCharacter' });
    mw({ type: 'cast/setCharacters' });
    const first = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(7000);
    await first;

    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    const again = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await expect(again).resolves.toEqual({ failedSlices: [] });
    expect(putBookState.mock.calls.map((c) => c[1].slice)).toEqual(['cast', 'manuscript']);
    err.mockRestore();
  });

  it('(iii-a) a newer edit to the same fields replaces the kept ones', async () => {
    putBookState.mockRejectedValue(down());
    const state: Record<string, unknown> = baseState({ cast: { characters: [{ id: 'old' }] } });
    const mw = persistenceMiddleware(makeStore(state))(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    const first = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(7000);
    await first;

    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    state.cast = { characters: [{ id: 'new' }] };
    mw({ type: 'cast/setCharacters' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(putBookState.mock.calls[0][1].patch).toEqual({ characters: [{ id: 'new' }] });
    err.mockRestore();
  });

  it('(iii-b) a newer edit to other fields of the shared state slice rides with the kept ones', async () => {
    putBookState.mockRejectedValue(down());
    const meta = {
      title: 'Renamed',
      author: 'Marin Vale',
      series: 'NCT · Book 2',
      narratorCredit: 'Anders Vale',
      genre: 'Literary fiction',
      publicationDate: '2026-05-09',
    };
    const state: Record<string, unknown> = baseState();
    const mw = persistenceMiddleware(makeStore(state))(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'ui/confirmCast' });
    const first = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(7000);
    await expect(first).resolves.toEqual({ failedSlices: ['state'] });

    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    state.bookMeta = {
      draft: null,
      saved: { 'book-1': meta },
      lastCommitted: { 'book-1': { saved: meta, draft: { title: 'Renamed', series: 'NCT · Book 2' } } },
    };
    mw({ type: 'bookMeta/commitDraft' });
    await advance(500);
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(putBookState.mock.calls[0][1].patch).toEqual({
      castConfirmed: true,
      title: 'Renamed',
      series: 'NCT · Book 2',
    });
    err.mockRestore();
  });

  it('(v) dropping the book’s kept saves (a full re-read, a delete): the next flush does not re-send the old roster', async () => {
    putBookState.mockRejectedValue(down());
    const state: Record<string, unknown> = baseState({ cast: { characters: [{ id: 'pre-reparse' }] } });
    const mw = persistenceMiddleware(makeStore(state))(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    const first = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(7000);
    await expect(first).resolves.toEqual({ failedSlices: ['cast'] });

    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    mw(dropRetainedSaves('book-1'));
    expect(mw(flushBookPersistence('book-1'))).toBeNull();
    mw({ type: 'manuscript/setSentenceCharacter' });
    await advance(500);
    expect(putBookState.mock.calls.map((c) => c[1].slice)).toEqual(['manuscript']);
    err.mockRestore();
  });

  it("(v-b) dropping one book's kept saves leaves another book's alone", async () => {
    putBookState.mockRejectedValue(down());
    const state: Record<string, unknown> = baseState();
    const mw = persistenceMiddleware(makeStore(state))(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    const first = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(7000);
    await first;

    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    mw(dropRetainedSaves('book-2'));
    const again = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await expect(again).resolves.toEqual({ failedSlices: [] });
    expect(putBookState).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('(iv) a 4xx refusal is not kept', async () => {
    putBookState.mockRejectedValueOnce(new Error('Book state PUT failed (409): refused'));
    const state: Record<string, unknown> = baseState();
    const mw = persistenceMiddleware(makeStore(state))(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    mw({ type: 'cast/setCharacters' });
    const first = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
    await advance(0);
    await expect(first).resolves.toEqual({ failedSlices: ['cast'] });
    expect(mw(flushBookPersistence('book-1'))).toBeNull();
    await advance(20000);
    expect(putBookState).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});

describe("a handler's given-up save toast names the book (#3421 N4)", () => {
  const down = () => new Error('Book state PUT failed (503): down');
  /* Edit a book, leave it for another before the retries run out, and return
     the toast raised under `dedupeKey`. */
  const givenUpToast = async (actionType: string, dedupeKey: string, error: Error) => {
    rejectCapped(error);
    const state: Record<string, unknown> = baseState({
      bookMeta: {
        draft: null,
        saved: { 'book-1': { title: 'The Northern Star', notes: 'n' } },
        /* A details commit sends the fields typed since the last accepted save. */
        lastCommitted: { 'book-1': { saved: { title: 'The Northern Star' }, draft: { notes: 'n' } } },
      },
    });
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    mw({ type: actionType });
    state.ui = { stage: { bookId: 'book-2' } };
    mw({ type: 'ui/openBook' });
    await advance(20000);
    err.mockRestore();
    return (store.dispatch as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .find((a) => a.payload?.dedupeKey === dedupeKey);
  };

  it.each(['manuscript/setSentencesCharacterBulk', 'manuscript/undoBulkReassign'])(
    'the %s line-reassignment toast names the book after a 5xx exhausts its retries',
    async (actionType) => {
      const toast = await givenUpToast(actionType, 'bulk-reassign-persist-failed', down());
      expect(toast.payload.message).toContain('"The Northern Star"');
      expect(toast.payload.message).toContain('Line reassignment');
    },
  );

  it('the book-details toast names the book after a 5xx exhausts its retries', async () => {
    const toast = await givenUpToast('bookMeta/commitDraft', 'book-meta-persist-failed', down());
    expect(toast.payload.message).toContain('"The Northern Star"');
  });

  it('a 4xx book-details refusal keeps its exact existing message', async () => {
    const sentence = 'A book already exists at that Author/Series/Title path.';
    const toast = await givenUpToast(
      'bookMeta/commitDraft',
      'book-meta-persist-failed',
      new Error(`Book state PUT failed (409): ${sentence}`),
    );
    expect(toast.payload.message).toBe(`Book details couldn't be saved: ${sentence}`);
  });
});

describe('a given-up save toast names the last-saved title (#3421 S2)', () => {
  const down = () => new Error('Book state PUT failed (503): down');
  /* Edit a book, leave it for another before the retries run out, and return
     the generic given-up toast for `book-1`. */
  const givenUpToast = async (state: Record<string, unknown>) => {
    putBookState.mockRejectedValue(down());
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    mw({ type: 'cast/setCharacters' });
    state.ui = { stage: { bookId: 'book-2' } };
    mw({ type: 'ui/openBook' });
    await advance(20000);
    err.mockRestore();
    return (store.dispatch as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .find((a) => a.payload?.dedupeKey === 'book-persist-failed:book-1');
  };

  it('names the title on disk, not the renamed title that never saved', async () => {
    const toast = await givenUpToast(
      baseState({
        bookMeta: {
          draft: null,
          saved: { 'book-1': { title: 'The Southern Cross' } },
          lastCommitted: {
            'book-1': { saved: { title: 'The Northern Star' }, draft: { title: 'The Southern Cross' } },
          },
        },
      }),
    );
    expect(toast.payload.message).toContain('"The Northern Star"');
    expect(toast.payload.message).not.toContain('Southern Cross');
  });

  it('falls back to the library title when bookMeta holds nothing for the book', async () => {
    const toast = await givenUpToast(
      baseState({
        library: { books: [{ bookId: 'book-1', title: 'The Library Title' }] },
      }),
    );
    expect(toast.payload.message).toContain('"The Library Title"');
  });
});

/* A Library Edit rename marks the book `needsFullRead` and reloads the library,
   but leaves this session's `bookMeta.saved` copy at the old title. */
describe('savedTitleOf and a stale bookMeta copy (#6424)', () => {
  const state = (libraryAhead: Record<string, true>) =>
    baseState({
      bookMeta: { draft: null, saved: { 'book-1': { title: 'Old Title' } }, libraryAhead },
      library: { books: [{ bookId: 'book-1', title: 'New Title' }] },
    }) as never;

  it('takes the library title while the library is ahead of bookMeta', () => {
    expect(savedTitleOf(state({ 'book-1': true }), 'book-1')).toBe('New Title');
  });

  it('keeps the bookMeta title otherwise', () => {
    expect(savedTitleOf(state({}), 'book-1')).toBe('Old Title');
  });

  it('falls back to bookMeta while the library is ahead but has no entry', () => {
    const s = baseState({
      bookMeta: {
        draft: null,
        saved: { 'book-1': { title: 'Old Title' } },
        libraryAhead: { 'book-1': true },
      },
      library: { books: [] },
    }) as never;
    expect(savedTitleOf(s, 'book-1')).toBe('Old Title');
  });
});

/* #6424 — a mark does not mean the library is newer: the stale refusal and
   Layout's re-mark do not re-read it. So the library entry has to follow every
   title this tab learns. */
describe('the library title follows the titles this tab learns (#6424)', () => {
  const entry = { bookId: 'book-1', title: 'Old Title' } as LibraryBook;
  const read = {
    bookId: 'book-1',
    state: { title: 'Old Title', author: 'Marin Vale', series: '' },
  };
  function setup() {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        changeLog: changeLogSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        library: librarySlice.reducer,
        notifications: notificationsSlice.reducer,
      },
      middleware: (getDefault) =>
        getDefault({ serializableCheck: false }).concat(persistenceMiddleware),
    });
    store.dispatch(
      libraryActions.hydrate({
        authors: [{ name: 'Marin Vale', series: [{ name: '', books: [{ ...entry }] }] }],
      }),
    );
    store.dispatch(bookMetaActions.hydrateFromBookState(read));
    return store;
  }
  const rename = (store: ReturnType<typeof setup>) => {
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'New Title' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'book-1' }));
  };
  const land = (store: ReturnType<typeof setup>) =>
    store.dispatch(
      bookMetaActions.commitFieldsLanded({
        bookId: 'book-1',
        landed: { title: 'New Title' },
        settled: ['title'],
      }),
    );
  const libraryTitles = (store: ReturnType<typeof setup>) => {
    const { books, authors } = store.getState().library;
    return [books[0].title, authors[0].series[0].books[0].title];
  };

  it('names a landed rename while the book is marked by a writer that re-reads no library', () => {
    const store = setup();
    rename(store);
    land(store);
    store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'book-1', refused: [] }));
    expect(savedTitleOf(store.getState() as never, 'book-1')).toBe('New Title');
  });

  const oldLibraryRead = () =>
    libraryActions.hydrate({
      authors: [{ name: 'Marin Vale', series: [{ name: '', books: [{ ...entry }] }] }],
    });

  it('keeps a landed rename when an older library read answers late, then a save is refused', () => {
    const store = setup();
    rename(store);
    land(store);
    store.dispatch(oldLibraryRead());
    store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'book-1', refused: [] }));
    expect(savedTitleOf(store.getState() as never, 'book-1')).toBe('New Title');
  });

  it('keeps preferring the library after a re-mark, until a full read reaches bookMeta', () => {
    const store = setup();
    store.dispatch(
      bookMetaActions.markNeedsFullRead({ bookId: 'book-1', libraryReread: true }),
    );
    store.dispatch(
      libraryActions.hydrate({
        authors: [
          { name: 'Marin Vale', series: [{ name: '', books: [{ ...entry, title: 'New Title' }] }] },
        ],
      }),
    );
    /* Layout can clear a mark, re-mark and return without hydrating the read. */
    store.dispatch(bookMetaActions.clearNeedsFullRead({ bookId: 'book-1', upTo: 1 }));
    store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'book-1' }));
    expect(savedTitleOf(store.getState() as never, 'book-1')).toBe('New Title');

    store.dispatch(bookMetaActions.hydrateFromBookState(read));
    expect(store.getState().bookMeta.libraryAhead?.['book-1']).toBeUndefined();
  });

  it('leaves the library title alone when a blank title lands', () => {
    const store = setup();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: '  ' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'book-1' }));
    store.dispatch(
      bookMetaActions.commitFieldsLanded({
        bookId: 'book-1',
        landed: { title: '  ' },
        settled: ['title'],
      }),
    );
    expect(libraryTitles(store)).toEqual(['Old Title', 'Old Title']);
  });

  it('updates the library title when a title save lands', async () => {
    const store = setup();
    store.dispatch(uiSlice.actions.openBook({ id: 'book-1', status: 'complete' }));
    rename(store);
    expect(libraryTitles(store)).toEqual(['Old Title', 'Old Title']);
    await advance(500);
    expect(putBookState).toHaveBeenCalledWith('book-1', {
      slice: 'state',
      patch: { title: 'New Title' },
    });
    expect(libraryTitles(store)).toEqual(['New Title', 'New Title']);
  });

  it('takes the title of a full read', () => {
    const store = setup();
    store.dispatch(
      bookMetaActions.hydrateFromBookState({
        ...read,
        state: { ...read.state, title: 'Disk Title' },
      }),
    );
    expect(libraryTitles(store)).toEqual(['Disk Title', 'Disk Title']);
  });

  it('keeps a landed title over a full read issued before it landed', () => {
    const store = setup();
    rename(store);
    land(store);
    store.dispatch(
      bookMetaActions.hydrateFromBookState({
        ...read,
        keepDraft: true,
        landedFields: ['title'],
      }),
    );
    expect(libraryTitles(store)).toEqual(['New Title', 'New Title']);
  });
});

/* Plan 289 — a re-sent save carries the revision it was built against, and a
   save the book has moved past is refused (D2, D6). Driven against the shared
   disk model, which applies the server's precondition and edit epoch. */
describe('re-sent saves carry their base revision (plan 289)', () => {
  const eliza = (name: string) => ({ id: 'c1', name, role: '', color: 'narrator' }) as Character;
  const isCast = (_id: string, req: { slice: string }) => req.slice === 'cast';
  const isState = (_id: string, req: { slice: string }) => req.slice === 'state';
  type Req = { slice: string; patch: Record<string, unknown>; baseRevision?: SliceRevision };
  const reqs = () => putBookState.mock.calls.map((c) => c[1] as Req);

  function setup(manuscript?: Record<string, unknown>) {
    const disk = createBookStateDisk();
    disk.seed('b1', {
      state: { title: 'The Northern Star', author: 'Marin Vale', castConfirmed: false },
      cast: { characters: [eliza('Eliza')] },
    });
    putBookState.mockImplementation((id: string, req: never) => disk.serve(id, req));
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        changeLog: changeLogSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        notifications: notificationsSlice.reducer,
      } as never,
      preloadedState: {
        ui: { stage: { kind: 'ready', bookId: 'b1', view: 'cast', currentChapterId: 3, openProfileId: null } },
        ...(manuscript ? { manuscript: { ...manuscriptSlice.getInitialState(), ...manuscript } } : {}),
        bookMeta: {
          draft: null,
          saved: {
            b1: {
              title: 'The Northern Star',
              author: 'Marin Vale',
              series: '',
              narratorCredit: 'Castwright',
              genre: null,
              publicationDate: null,
              description: null,
              notes: null,
            },
          },
          prosodyEnabled: {},
        },
      } as never,
      middleware: (gDM) => gDM().concat(persistenceMiddleware),
    });
    /* The full read Layout makes on open. */
    learn(store, disk.revisions('b1'), store.dispatch(beginFullRead('b1')) as unknown as number);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    return { disk, store, restore: () => err.mockRestore() };
  }
  type S = ReturnType<typeof setup>['store'];
  type Disk = ReturnType<typeof setup>['disk'];
  function learn(store: S, revisions: Record<string, SliceRevision>, seq: number) {
    store.dispatch(learnSliceRevisions('b1', revisions, seq));
  }
  const rename = (store: S, name: string) => store.dispatch(castActions.setCharacters([eliza(name)]));
  const castName = (disk: Disk) => (disk.books.get('b1')!.cast!.characters[0] as Character).name;
  const outcomes = (disk: Disk) => disk.log.map((p) => p.outcome);
  const staleToasts = (store: S) =>
    (store.getState() as { notifications: { toasts: { dedupeKey?: string; message: string }[] } })
      .notifications.toasts.filter((t) => t.dedupeKey === 'book-persist-stale:b1');
  const marks = (store: S) =>
    (store.getState() as { bookMeta: { needsFullRead?: Record<string, number> } }).bookMeta.needsFullRead?.b1;
  /* Layout's full read of b1, in its order: the mark is cleared, the kept
     saves are let go, the tokens learnt, then the slices hydrated. */
  function fullRead(store: S, disk: Disk) {
    const seq = store.dispatch(beginFullRead('b1')) as unknown as number;
    store.dispatch(bookMetaActions.clearNeedsFullRead({ bookId: 'b1', upTo: marks(store) ?? 0 }));
    store.dispatch(dropRetainedSaves('b1', true));
    learn(store, disk.revisions('b1'), seq);
    store.dispatch(
      bookMetaActions.hydrateFromBookState({ bookId: 'b1', state: disk.books.get('b1')!.state as never }),
    );
  }

  /* A cast save whose four attempts all fail: kept for the book's next flush. */
  async function keepCastSave(store: S, disk: Disk, name: string) {
    disk.failNext(4, isCast);
    rename(store, name);
    void store.dispatch(flushBookPersistence('b1'));
    await advance(8000);
  }

  it('attempt 0 carries no base; its retries and the replay of the kept save carry the captured base', async () => {
    const { disk, store, restore } = setup();
    const captured = disk.revision('b1', 'cast');
    await keepCastSave(store, disk, 'Eliza Vane');
    store.dispatch(flushBookPersistence('b1'));
    await advance(0);
    const sent = reqs();
    expect(sent).toHaveLength(5);
    expect(sent[0].baseRevision).toBeUndefined();
    for (const r of sent.slice(1)) expect(r.baseRevision).toEqual(captured);
    expect(outcomes(disk)).toEqual(['503', '503', '503', '503', 'ok']);
    restore();
  });

  /* Pass 7 (OD-C2) — only a kept field carries its base: an outside write to
     it refuses it, while a live field sent beside it is unconditional, as on
     `main`. */
  it('a live build merged with a kept save: an outside write refuses the kept field, and the live field overwrites', async () => {
    const { disk, store, restore } = setup();
    const captured = disk.revision('b1', 'state');
    /* Keep T1: its save is given up on after the user left the book. */
    disk.failNext(4, isState);
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    store.dispatch(uiSlice.actions.goHome());
    await advance(8000);

    /* Another writer renames the book and writes notes; back on the book, a
       live notes commit merges with the kept book-meta fields. */
    disk.write('b1', 'state', { ...disk.books.get('b1')!.state, title: 'Elsewhere', notes: 'theirs' });
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'cast_pending' }));
    store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'n' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await advance(600);

    const refused = reqs().at(-2)!;
    expect(refused.patch).toEqual({ title: 'T1', notes: 'n' });
    expect(refused.baseRevision?.title).toBe(captured.title);
    expect(refused.baseRevision).not.toHaveProperty('notes');
    expect(outcomes(disk).slice(-2)).toEqual(['409', 'ok']);
    expect(reqs().at(-1)!.patch).toEqual({ notes: 'n' });
    expect(disk.books.get('b1')!.state).toMatchObject({ title: 'Elsewhere', notes: 'n' });
    expect(staleToasts(store)).toHaveLength(1);
    expect(marks(store)).toBe(1);
    restore();
  });

  it('a second state build in the same window keeps the kept fields it was merged with, and the kept base', async () => {
    const { disk, store, restore } = setup();
    const captured = disk.revision('b1', 'state');
    disk.failNext(4, isState);
    store.dispatch({ type: 'ui/confirmCast' });
    void store.dispatch(flushBookPersistence('b1'));
    await advance(8000);

    /* Two book-meta commits inside one debounce window, after the kept
       castConfirmed: the second build merges over the first. */
    store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'a' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'b' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await advance(600);

    const last = reqs().at(-1)!;
    expect(last.patch).toMatchObject({ castConfirmed: true, notes: 'b' });
    /* Pass 7 (C1) — the base covers the kept field only; the live ones have none. */
    expect(last.baseRevision).toEqual({ castConfirmed: captured.castConfirmed });
    expect(outcomes(disk).at(-1)).toBe('ok');
    expect(disk.books.get('b1')!.state).toMatchObject({ castConfirmed: true, notes: 'b' });
    restore();
  });

  /* #3784 (owner decision) — queued `state` edits combine, newest value per
     field, instead of the later build replacing the queued patch. */
  it('two queued state edits with no kept save combine into one send, and its success prunes the rollback baseline', async () => {
    const { disk, store, restore } = setup();
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'X' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    store.dispatch({ type: 'ui/confirmCast' });
    await advance(600);

    expect(reqs()).toHaveLength(1);
    expect(reqs()[0].patch).toEqual({ title: 'X', castConfirmed: true });
    expect(reqs()[0].baseRevision).toBeUndefined();
    expect(disk.books.get('b1')!.state).toMatchObject({ title: 'X', castConfirmed: true });
    /* The book-meta edit's own success handler still ran. */
    expect(
      (store.getState() as { bookMeta: { lastCommitted?: Record<string, unknown> } }).bookMeta.lastCommitted?.b1,
    ).toBeUndefined();
    restore();
  });

  it('a confirmCast after a commit that carried a kept title sends the newer title live, and no field it did not type', async () => {
    const { disk, store, restore } = setup();
    /* Keep T1: its save is given up on after the user left the book. */
    disk.failNext(4, isState);
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    store.dispatch(uiSlice.actions.goHome());
    await advance(8000);
    expect(outcomes(disk)).toEqual(['503', '503', '503', '503']);

    /* Back on the book: the user commits T2, and confirmCast follows in the same window. */
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'cast_pending' }));
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T2' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    store.dispatch({ type: 'ui/confirmCast' });
    await advance(600);

    expect(reqs()).toHaveLength(5);
    const last = reqs().at(-1)!;
    /* Pass 7 (C1) — title and castConfirmed are live (no base). #3784 review
       pass 9 — the commits typed only the title, so no other book-meta field
       rides along. */
    expect(last.patch).toEqual({ title: 'T2', castConfirmed: true });
    expect(last.baseRevision).toBeUndefined();
    expect(outcomes(disk).at(-1)).toBe('ok');
    expect(disk.books.get('b1')!.state).toMatchObject({ title: 'T2', castConfirmed: true });
    restore();
  });

  /* #3784 (owner decision) — a rolled-back save undoes only the book-meta
     edit; the castConfirmed combined into it is kept and re-sent. */
  it('a combined commit + confirmCast that gives up with the book open rolls back the commit and keeps castConfirmed', async () => {
    const { disk, store, restore } = setup();
    const captured = disk.revision('b1', 'state');
    disk.failNext(4, isState);
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'X' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    store.dispatch({ type: 'ui/confirmCast' });
    await advance(8000);
    const meta = (store.getState() as { bookMeta: { saved: Record<string, { title: string }>; draft: { title?: string } | null } }).bookMeta;
    expect(meta.saved.b1.title).toBe('The Northern Star');
    expect(meta.draft?.title).toBe('X');

    store.dispatch(flushBookPersistence('b1'));
    await advance(0);
    const last = reqs().at(-1)!;
    expect(last.patch).toEqual({ castConfirmed: true });
    expect(last.baseRevision).toEqual({ castConfirmed: captured.castConfirmed });
    expect(disk.books.get('b1')!.state).toMatchObject({ title: 'The Northern Star', castConfirmed: true });
    restore();
  });

  it('a full read stamped before a PUT landed does not overwrite what the PUT taught', async () => {
    const { disk, store, restore } = setup();
    const before = disk.revisions('b1');
    const seq = store.dispatch(beginFullRead('b1')) as unknown as number;
    rename(store, 'Eliza X');
    await advance(500);
    /* The read's response arrives late, carrying the pre-write tokens. */
    learn(store, before, seq);
    disk.failNext(1, isCast);
    rename(store, 'Eliza Y');
    await advance(1600);
    expect(outcomes(disk)).toEqual(['ok', '503', 'ok']);
    expect(castName(disk)).toBe('Eliza Y');
    restore();
  });

  it('voice override: a kept roster is refused after another book applied a linked override to this one', async () => {
    const { disk, store, restore } = setup();
    await keepCastSave(store, disk, 'Eliza Vane');
    const overridden = [{ ...eliza('Eliza'), overrideTtsVoices: { qwen: { name: 'designed-1' } } }];
    disk.write('b1', 'cast', { characters: overridden });
    store.dispatch(flushBookPersistence('b1'));
    await advance(0);
    expect(outcomes(disk).at(-1)).toBe('409');
    expect(disk.books.get('b1')!.cast!.characters).toEqual(overridden);
    restore();
  });

  it('wipe: a retrying confirmCast that spans a re-parse is refused, and the book stays unconfirmed', async () => {
    const { disk, store, restore } = setup();
    disk.failNext(1, isState);
    store.dispatch({ type: 'ui/confirmCast' });
    await advance(500);
    disk.reparse('b1');
    await advance(1000);
    expect(outcomes(disk)).toEqual(['503', '409']);
    expect(disk.books.get('b1')!.state.castConfirmed).toBe(false);
    restore();
  });

  it('D2 on a retry: toasts once, does not roll back, is not kept, and marks the book', async () => {
    const { disk, store, restore } = setup();
    disk.write('b1', 'state', { ...disk.books.get('b1')!.state, title: 'Elsewhere' });
    disk.failNext(1, isState);
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.setDraftField({ field: 'author', value: 'A1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await advance(2000);

    /* Pass 7 (C6) — only the stale title is dropped; the other based field of
       the commit goes in a follow-up. */
    expect(outcomes(disk)).toEqual(['503', '409', 'ok']);
    expect(reqs().at(-1)!.patch).toEqual({ author: 'A1' });
    expect(disk.books.get('b1')!.state).toMatchObject({ title: 'Elsewhere', author: 'A1' });
    expect(staleToasts(store)).toHaveLength(1);
    expect(staleToasts(store)[0].message).toContain('changed elsewhere');
    const meta = (store.getState() as { bookMeta: { saved: { b1: { title: string } }; draft: unknown } }).bookMeta;
    expect(meta.saved.b1.title).toBe('T1');
    expect(meta.draft).toBeNull();
    expect(marks(store)).toBe(1);
    expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
    restore();
  });

  it('D2 on a replay: toasts once naming the book, is not kept, and marks the book', async () => {
    const { disk, store, restore } = setup();
    await keepCastSave(store, disk, 'Eliza Vane');
    disk.write('b1', 'cast', { characters: [eliza('Elsewhere')] });
    store.dispatch(flushBookPersistence('b1'));
    await advance(0);
    expect(outcomes(disk).at(-1)).toBe('409');
    expect(staleToasts(store)).toHaveLength(1);
    expect(staleToasts(store)[0].message).toContain('"The Northern Star"');
    expect(marks(store)).toBe(1);
    expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
    restore();
  });

  /* P6-3 (#3784) — X's attempt 0 fails and its retry is held while `overtake`
     runs; X's retry then answers. */
  async function staleRetryAfter(store: S, disk: Disk, overtake: () => Promise<void>) {
    disk.failNext(1, isCast);
    rename(store, 'Eliza X');
    await advance(500);
    let release!: () => void;
    putBookState.mockImplementationOnce(
      (id: string, req: never) =>
        new Promise((resolve, reject) => {
          release = () => {
            try {
              resolve(disk.put(id, req));
            } catch (e) {
              reject(e);
            }
          };
        }),
    );
    await advance(1000);
    store.dispatch(bookMetaActions.setDraftField({ field: 'notes', value: 'typing' }));
    await overtake();
    release();
    await advance(0);
  }
  const draft = (store: S) => (store.getState() as { bookMeta: { draft: { notes?: string } | null } }).bookMeta.draft;

  /* Pass 7 (C9, OD-C3) — single flight: Y waits behind X's held retry, and an
     outside write makes that retry stale. Y already replaced X in the outbox,
     so Y owns the outcome and is sent unconditionally. */
  it('a stale refusal of a value a newer edit replaced neither toasts nor forces a re-read, and sends the newer value', async () => {
    const { disk, store, restore } = setup();
    await staleRetryAfter(store, disk, async () => {
      rename(store, 'Eliza Y');
      disk.write('b1', 'cast', { characters: [eliza('Elsewhere')] });
      await advance(500);
    });
    expect(outcomes(disk)).toEqual(['503', '409', 'ok']);
    expect(castName(disk)).toBe('Eliza Y');
    expect(staleToasts(store)).toHaveLength(0);
    expect(marks(store)).toBeUndefined();
    expect(draft(store)?.notes).toBe('typing');
    restore();
  });

  it('a stale refusal no newer edit replaced still toasts and forces a re-read', async () => {
    const { disk, store, restore } = setup();
    await staleRetryAfter(store, disk, async () => {
      disk.write('b1', 'cast', { characters: [eliza('Elsewhere')] });
    });
    expect(outcomes(disk)).toEqual(['503', '409']);
    expect(castName(disk)).toBe('Elsewhere');
    expect(staleToasts(store)).toHaveLength(1);
    expect(marks(store)).toBe(1);
    restore();
  });

  /* P6-4 (#3784), pass 7 (C5, OD-C1) — a kept castConfirmed rides a notes
     commit whose send fails; a title commit made during the backoff rides the
     scheduled retry, next to the failed fields with their bases. */
  const commit = (store: S, field: 'title' | 'notes', value: string) => {
    store.dispatch(bookMetaActions.setDraftField({ field, value }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
  };
  async function commitDuringKeptBackoff(store: S, disk: Disk) {
    disk.failNext(4, isState);
    store.dispatch({ type: 'ui/confirmCast' });
    void store.dispatch(flushBookPersistence('b1'));
    await advance(8000);
    disk.failNext(1, isState);
    commit(store, 'notes', 'a');
    await advance(600);
    commit(store, 'title', 'T');
    await advance(2000);
    expect(outcomes(disk).slice(-2)).toEqual(['503', 'ok']);
    expect(disk.books.get('b1')!.state).toMatchObject({ title: 'T', notes: 'a' });
  }

  it("a commit during a kept castConfirmed's backoff rides its retry, and castConfirmed keeps its base", async () => {
    const { disk, store, restore } = setup();
    const captured = disk.revision('b1', 'state');
    await commitDuringKeptBackoff(store, disk);
    const retry = reqs().at(-1)!;
    expect(retry.patch).toMatchObject({ castConfirmed: true, title: 'T', notes: 'a' });
    expect(retry.baseRevision?.castConfirmed).toBe(captured.castConfirmed);
    expect(retry.baseRevision?.notes).toBe(captured.notes);
    expect(retry.baseRevision).not.toHaveProperty('title');
    expect(disk.books.get('b1')!.state.castConfirmed).toBe(true);
    expect(staleToasts(store)).toHaveLength(0);
    expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
    restore();
  });

  it('a kept castConfirmed is refused once the book changed elsewhere: toast and re-read', async () => {
    const { disk, store, restore } = setup();
    disk.failNext(4, isState);
    store.dispatch({ type: 'ui/confirmCast' });
    void store.dispatch(flushBookPersistence('b1'));
    await advance(8000);
    disk.reparse('b1');
    store.dispatch(flushBookPersistence('b1'));
    await advance(0);
    expect(reqs().at(-1)!.patch).toEqual({ castConfirmed: true });
    expect(outcomes(disk).at(-1)).toBe('409');
    expect(disk.books.get('b1')!.state.castConfirmed).toBe(false);
    expect(staleToasts(store)).toHaveLength(1);
    expect(marks(store)).toBe(1);
    restore();
  });

  it('a save given up on after leaving the book keeps the kept field it carried and the edit that rode its retry', async () => {
    const { disk, store, restore } = setup();
    disk.failNext(4, isState);
    store.dispatch({ type: 'ui/confirmCast' });
    void store.dispatch(flushBookPersistence('b1'));
    await advance(8000);
    /* The notes commit carrying the kept castConfirmed fails all four
       attempts; the title commit, made during its backoff as the user leaves,
       rides its retries. */
    disk.failNext(4, isState);
    commit(store, 'notes', 'a');
    await advance(600);
    commit(store, 'title', 'T');
    store.dispatch(uiSlice.actions.goHome());
    await advance(8000);
    expect(outcomes(disk).slice(-4)).toEqual(['503', '503', '503', '503']);

    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'cast_pending' }));
    store.dispatch(flushBookPersistence('b1'));
    await advance(0);
    expect(reqs().at(-1)!.patch).toMatchObject({ castConfirmed: true, title: 'T', notes: 'a' });
    expect(outcomes(disk).at(-1)).toBe('ok');
    expect(disk.books.get('b1')!.state).toMatchObject({ castConfirmed: true, title: 'T', notes: 'a' });
    restore();
  });

  it('a stale refusal of a field the newer send did not carry still toasts and re-reads', async () => {
    const { disk, store, restore } = setup();
    disk.failNext(4, isState);
    store.dispatch({ type: 'ui/confirmCast' });
    void store.dispatch(flushBookPersistence('b1'));
    await advance(8000);
    let release!: () => void;
    putBookState.mockImplementationOnce(
      (id: string, req: never) =>
        new Promise((resolve, reject) => {
          release = () => {
            try {
              resolve(disk.put(id, req));
            } catch (e) {
              reject(e);
            }
          };
        }),
    );
    commit(store, 'notes', 'a');
    await advance(600);
    disk.reparse('b1');
    commit(store, 'title', 'T');
    release();
    await advance(600);
    expect(outcomes(disk)).toEqual(['503', '503', '503', '503', '409', 'ok']);
    expect(disk.books.get('b1')!.state).toMatchObject({ castConfirmed: false, title: 'T' });
    expect(staleToasts(store)).toHaveLength(1);
    expect(marks(store)).toBe(1);
    restore();
  });

  /* Pass 7 (OD-C1, R2) — the confirmCast made while the commit's PUT is out
     waits for the retry; the path-taken 4xx rolls the commit back, and
     castConfirmed goes alone in the follow-up. */
  it('book-meta fields that ride a queued confirmCast keep their refusal toast and rollback', async () => {
    const { disk, store, restore } = setup();
    let fail!: () => void;
    putBookState.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error('Book state PUT failed (503): Service Unavailable'));
        }),
    );
    putBookState.mockImplementationOnce(() =>
      Promise.reject(new Error('Book state PUT failed (409): A book already exists at that Author/Series/Title path.')),
    );
    commit(store, 'title', 'Collides');
    await advance(600);
    store.dispatch({ type: 'ui/confirmCast' });
    fail();
    await advance(1600);
    expect(reqs().at(-2)!.patch).toMatchObject({ castConfirmed: true, title: 'Collides' });
    expect(reqs().at(-1)!.patch).toEqual({ castConfirmed: true });
    const state = store.getState() as {
      bookMeta: { saved: { b1: { title: string } }; draft: { title?: string } | null };
      notifications: { toasts: { dedupeKey?: string }[] };
    };
    expect(state.notifications.toasts.map((t) => t.dedupeKey)).toContain('book-meta-persist-failed');
    expect(state.bookMeta.saved.b1.title).toBe('The Northern Star');
    expect(state.bookMeta.draft?.title).toBe('Collides');
    expect(disk.books.get('b1')!.state).toMatchObject({ title: 'The Northern Star', castConfirmed: true });
    restore();
  });

  /* A combined commit + confirmCast send that the server refuses (a 4xx)
     after a newer build of the key was made. */
  function refuseLater() {
    let refuse!: () => void;
    putBookState.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          refuse = () =>
            reject(new Error('Book state PUT failed (409): A book already exists at that Author/Series/Title path.'));
        }),
    );
    return () => refuse();
  }
  type MetaState = {
    bookMeta: { saved: { b1: { title: string } }; draft: { title?: string } | null };
    notifications: { toasts: { dedupeKey?: string }[] };
  };
  const metaToasts = (store: S) =>
    (store.getState() as MetaState).notifications.toasts.filter((t) => t.dedupeKey === 'book-meta-persist-failed');

  it('a refused send rolls back and toasts the book-meta fields no newer build replaced', async () => {
    const { disk, store, restore } = setup();
    const refuse = refuseLater();
    commit(store, 'title', 'Collides');
    store.dispatch({ type: 'ui/confirmCast' });
    await advance(600);
    expect(reqs().at(-1)!.patch).toMatchObject({ castConfirmed: true, title: 'Collides' });
    /* The newer build carries castConfirmed only. */
    store.dispatch({ type: 'ui/confirmCast' });
    refuse();
    await advance(600);
    expect(reqs().at(-1)!.patch).toEqual({ castConfirmed: true });
    expect(outcomes(disk).at(-1)).toBe('ok');
    const state = store.getState() as MetaState;
    expect(metaToasts(store)).toHaveLength(1);
    expect(state.bookMeta.saved.b1.title).toBe('The Northern Star');
    expect(state.bookMeta.draft?.title).toBe('Collides');
    expect(disk.books.get('b1')!.state).toMatchObject({ castConfirmed: true, title: 'The Northern Star' });
    restore();
  });

  it('a refused send whose every book-meta field a newer commit replaced neither rolls back nor toasts', async () => {
    const { disk, store, restore } = setup();
    const refuse = refuseLater();
    commit(store, 'title', 'Collides');
    await advance(600);
    commit(store, 'title', 'Other');
    refuse();
    await advance(600);
    expect(outcomes(disk).at(-1)).toBe('ok');
    const state = store.getState() as MetaState;
    expect(metaToasts(store)).toHaveLength(0);
    expect(state.bookMeta.saved.b1.title).toBe('Other');
    expect(state.bookMeta.draft).toBeNull();
    expect(disk.books.get('b1')!.state).toMatchObject({ title: 'Other' });
    restore();
  });

  it('a refused send whose book-meta fields a newer commit replaced does not roll them back, and re-sends castConfirmed', async () => {
    const { disk, store, restore } = setup();
    const refuse = refuseLater();
    commit(store, 'title', 'Collides');
    store.dispatch({ type: 'ui/confirmCast' });
    await advance(600);
    /* Only castConfirmed is left uncovered: a plain 4xx with no handler. */
    commit(store, 'title', 'Other');
    refuse();
    await advance(600);
    expect(outcomes(disk).at(-1)).toBe('ok');
    const state = store.getState() as MetaState;
    expect(metaToasts(store)).toHaveLength(0);
    expect(state.bookMeta.saved.b1.title).toBe('Other');
    expect(disk.books.get('b1')!.state).toMatchObject({ title: 'Other' });
    /* R2 (c, pass 7) — the castConfirmed the refused send carried is not lost. */
    expect(disk.books.get('b1')!.state.castConfirmed).toBe(true);
    restore();
  });

  /* Plan 289 pass 7 (C) — one request in flight per (book, slice), and a
     per-field outbox. Each test seeds `known` with setup()'s full read. */
  describe('single-flight outbox (pass 7, C)', () => {
    type R = { slice: string; patch?: unknown };
    const carries = (req: R, f: string) => req.slice === 'state' && f in ((req.patch ?? {}) as object);
    const isTitle = (_id: string, req: R) => carries(req, 'title');
    const isConfirm = (_id: string, req: R) => carries(req, 'castConfirmed');
    const toastKeys = (store: S) =>
      (store.getState() as MetaState).notifications.toasts.map((t) => t.dedupeKey);
    const stateOnDisk = (disk: Disk) => disk.books.get('b1')!.state;
    /* A kept castConfirmed: its four attempts fail while the book stays open. */
    async function keepConfirm(store: S, disk: Disk) {
      disk.failNext(4, isState);
      store.dispatch({ type: 'ui/confirmCast' });
      void store.dispatch(flushBookPersistence('b1'));
      await advance(8000);
    }

    it('R1: a 200 for an in-flight confirmCast does not lend its title token to a queued rename', async () => {
      const { disk, store, restore } = setup();
      const release = disk.hold(isConfirm);
      store.dispatch({ type: 'ui/confirmCast' });
      await advance(500);
      disk.failNext(1, isTitle);
      commit(store, 'title', 'Mine');
      disk.write('b1', 'state', { ...stateOnDisk(disk), title: 'Theirs' });
      await advance(500);
      release();
      await advance(3000);
      expect(stateOnDisk(disk).title).toBe('Theirs');
      expect(staleToasts(store)).toHaveLength(1);
      expect(marks(store)).toBe(1);
      restore();
    });

    it('R1-learn: a landed confirmCast teaches only castConfirmed, so a retried rename is refused', async () => {
      const { disk, store, restore } = setup();
      disk.write('b1', 'state', { ...stateOnDisk(disk), title: 'Theirs' });
      store.dispatch({ type: 'ui/confirmCast' });
      await advance(500);
      disk.failNext(1, isTitle);
      commit(store, 'title', 'Mine');
      await advance(3000);
      expect(outcomes(disk)).toContain('409');
      expect(stateOnDisk(disk).title).toBe('Theirs');
      restore();
    });

    it.each([
      { name: '(a) book open', leave: false },
      { name: '(b) book left', leave: true },
    ])('R2 $name: a refused rename rolls back, and the kept castConfirmed it carried lands in a follow-up', async ({ leave }) => {
      const { disk, store, restore } = setup();
      await keepConfirm(store, disk);
      const before = toastKeys(store).length;
      disk.refuseNext('book_path_taken', isTitle);
      commit(store, 'title', 'Collides');
      if (leave) store.dispatch(uiSlice.actions.goHome());
      await advance(600);
      const meta = (store.getState() as MetaState).bookMeta;
      expect(meta.saved.b1.title).toBe('The Northern Star');
      expect(meta.draft?.title).toBe(leave ? undefined : 'Collides');
      expect(reqs().at(-1)!.patch).toEqual({ castConfirmed: true });
      expect(stateOnDisk(disk)).toMatchObject({ title: 'The Northern Star', castConfirmed: true });
      expect(toastKeys(store).slice(before)).toEqual(['book-meta-persist-failed']);
      restore();
    });

    it("R3: a rename riding confirmCast's retry is not refused for its own unacknowledged write", async () => {
      const { disk, store, restore } = setup();
      disk.failNext(1, isState);
      store.dispatch({ type: 'ui/confirmCast' });
      await advance(600);
      const release = disk.hold(isTitle, { afterWrite: true });
      commit(store, 'title', 'T1');
      await advance(900);
      commit(store, 'title', 'T2');
      await advance(600);
      release();
      await advance(2000);
      expect(stateOnDisk(disk)).toMatchObject({ title: 'T2', castConfirmed: true });
      expect(staleToasts(store)).toHaveLength(0);
      expect(marks(store)).toBeUndefined();
      restore();
    });

    it('single flight: overlapping state and cast saves keep one PUT in transit per key, newest value wins', async () => {
      const { disk, store, restore } = setup();
      const releaseState = disk.hold(isState);
      commit(store, 'title', 'A');
      await advance(600);
      store.dispatch({ type: 'ui/confirmCast' });
      await advance(600);
      const releaseCast = disk.hold(isCast);
      rename(store, 'Eliza X');
      await advance(600);
      rename(store, 'Eliza Y');
      await advance(600);
      commit(store, 'title', 'B');
      await advance(600);
      releaseState();
      releaseCast();
      await advance(3000);
      expect(disk.maxInTransit('b1', 'state')).toBe(1);
      expect(disk.maxInTransit('b1', 'cast')).toBe(1);
      expect(stateOnDisk(disk)).toMatchObject({ title: 'B', castConfirmed: true });
      expect(castName(disk)).toBe('Eliza Y');
      restore();
    });

    it('a sentence edit made while a merge is in flight keeps the tombstone in the follow-up (fs-58)', async () => {
      const { disk, store, restore } = setup({
        sentences: [
          { id: 1, chapterId: 1, text: 'One.', characterId: 'narrator' },
          { id: 2, chapterId: 1, text: 'Two.', characterId: 'narrator' },
        ],
        mergedAwayKeys: [],
      });
      const release = disk.hold((_id, req) => req.slice === 'manuscript');
      store.dispatch(manuscriptActions.mergeSentences({ chapterId: 1, sentenceIds: [1, 2] }));
      await advance(500);
      store.dispatch(manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId: 1, characterId: 'eliza' }));
      await advance(600);
      release();
      await advance(100);
      expect(reqs().at(-1)!.patch).toMatchObject({ mergedAwayKeys: ['1:2'] });
      const onDisk = disk.books.get('b1')!.manuscript!;
      expect(onDisk.mergedAwayKeys).toEqual(['1:2']);
      expect((onDisk.sentences[0] as { characterId: string }).characterId).toBe('eliza');
      restore();
    });

    const sentences = (text = 'One.') => [
      { id: 1, chapterId: 1, text, characterId: 'narrator' },
      { id: 2, chapterId: 1, text: 'Two.', characterId: 'narrator' },
    ];

    /* C1 / C6 — a manuscript build is ONE unit: the refused `sentences` takes
       `mergedAwayKeys` with it, so nothing is re-sent (a split send would write
       the file without its tombstones, fs-58). */
    it('a manuscript 409 naming only sentences drops the whole build: nothing is re-sent', async () => {
      const { disk, store, restore } = setup({ sentences: sentences(), mergedAwayKeys: [] });
      disk.write('b1', 'manuscript', { sentences: sentences(), mergedAwayKeys: [] });
      learn(store, disk.revisions('b1'), store.dispatch(beginFullRead('b1')) as unknown as number);
      disk.failNext(1, (_id, req) => req.slice === 'manuscript');
      store.dispatch(manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId: 1, characterId: 'eliza' }));
      await advance(600);
      disk.write('b1', 'manuscript', { sentences: sentences('Theirs.'), mergedAwayKeys: [] });
      await advance(5000);
      expect(outcomes(disk)).toEqual(['503', '409']);
      expect(reqs().filter((r) => r.slice === 'manuscript')).toHaveLength(2);
      expect((disk.books.get('b1')!.manuscript!.sentences[0] as { text: string }).text).toBe('Theirs.');
      expect(staleToasts(store)).toHaveLength(1);
      expect(marks(store)).toBe(1);
      expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
      restore();
    });

    /* C2 — a bulk reassignment still unsent owns the unit's failure toast even
       when a plain edit rode along in the same window. */
    it('a plain manuscript edit made after a bulk reassignment keeps the bulk toast on a refusal', async () => {
      const { disk, store, restore } = setup({ sentences: sentences(), mergedAwayKeys: [] });
      disk.refuseNext('book_path_taken', (_id, req) => req.slice === 'manuscript');
      store.dispatch(
        manuscriptActions.setSentencesCharacterBulk({
          keys: [{ chapterId: 1, sentenceId: 1 }],
          characterId: 'eliza',
          targetLabel: 'Eliza',
        }),
      );
      store.dispatch(manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId: 2, characterId: 'eliza' }));
      await advance(600);
      expect(outcomes(disk)).toEqual(['refused']);
      expect(toastKeys(store)).toContain('bulk-reassign-persist-failed');
      expect(toastKeys(store)).not.toContain('book-persist-failed:b1');
      expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
      restore();
    });

    /* C6 — a 409 with no usable `fields` reads as "every based unit": the kept
       castConfirmed (which has a base) is dropped, the live commit that rode
       beside it (no base) is not, and the flight ends after the follow-up. */
    it.each([
      { name: 'missing', fields: undefined },
      { name: 'empty', fields: [] },
    ])('a stale 409 with $name fields drops the based unit only, and the live fields go in a follow-up', async ({ fields }) => {
      const { disk, store, restore } = setup();
      await keepConfirm(store, disk);
      putBookState.mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error('Book state PUT failed (409): stale'), { code: 'stale_revision', fields }),
        ),
      );
      commit(store, 'title', 'T');
      await advance(5000);
      expect(reqs().at(-2)!.patch).toMatchObject({ castConfirmed: true, title: 'T' });
      expect(reqs().at(-1)!.patch).toMatchObject({ title: 'T' });
      expect(reqs().at(-1)!.patch).not.toHaveProperty('castConfirmed');
      expect(stateOnDisk(disk)).toMatchObject({ title: 'T', castConfirmed: false });
      expect(staleToasts(store)).toHaveLength(1);
      expect(marks(store)).toBe(1);
      expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
      restore();
    });

    /* C6 / termination — a 4xx on a send with no rollback handler is final: its
       entries go, nothing is kept, and the flight ends. (Capped, as below: a
       loop would otherwise never yield.) */
    it('a 404 drops the key’s outbox and ends the flight: one send, nothing kept', async () => {
      const { disk, store, restore } = setup();
      let sends = 0;
      putBookState.mockImplementation(() => {
        sends += 1;
        return sends > 6 ? Promise.resolve(undefined) : Promise.reject(new Error('Book state PUT failed (404): Book not found'));
      });
      rename(store, 'Eliza X');
      await advance(10_000);
      expect(sends).toBe(1);
      expect(castName(disk)).toBe('Eliza');
      expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
      expect(sends).toBe(1);
      restore();
    });

    it('a stale refusal of a send that carried no base is final: one send, one toast, one mark, no loop', async () => {
      const { disk, store, restore } = setup();
      /* The server only names fields that had a base, so this is a mock or a
         future server. It is capped: a loop would otherwise never yield. */
      let sends = 0;
      putBookState.mockImplementation(() => {
        sends += 1;
        return Promise.reject(
          sends > 6
            ? new Error('Book state PUT failed (400): loop cap')
            : Object.assign(new Error('Book state PUT failed (409): stale'), { code: 'stale_revision', fields: ['title'] }),
        );
      });
      commit(store, 'title', 'Mine');
      await advance(10_000);
      expect(sends).toBe(1);
      expect(staleToasts(store)).toHaveLength(1);
      expect(marks(store)).toBe(1);
      expect(stateOnDisk(disk).title).toBe('The Northern Star');
      restore();
    });

    it('a full read is ignored only for the fields a PUT landed on since it was stamped', async () => {
      const { disk, store, restore } = setup();
      disk.write('b1', 'state', { ...stateOnDisk(disk), title: 'X' });
      const seq = store.dispatch(beginFullRead('b1')) as unknown as number;
      const read = disk.revisions('b1');
      store.dispatch({ type: 'ui/confirmCast' });
      await advance(500);
      learn(store, read, seq);
      store.dispatch(
        bookMetaActions.hydrateFromBookState({
          bookId: 'b1',
          state: { title: 'X', author: 'Marin Vale', series: '', prosodyEnabled: false } as never,
        }),
      );
      disk.failNext(1, isTitle);
      commit(store, 'title', 'Y');
      await advance(2000);
      const retry = reqs().find((r, i) => i > 0 && 'title' in r.patch && r.baseRevision);
      expect(retry?.baseRevision?.title).toBe(read.state.title);
      expect(stateOnDisk(disk).title).toBe('Y');
      restore();
    });


    /* #3784 review pass 9 — the pass-8 hold is gone: a marked book's `state`
       sends go out on their debounce like any other, before its re-read. */
    it('a marked book sends its state saves at once, not after its full read', async () => {
      const { disk, store, restore } = setup();
      store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'b1' }));
      store.dispatch({ type: 'ui/confirmCast' });
      rename(store, 'Eliza X');
      await advance(600);
      expect(reqs().map((r) => r.slice).sort()).toEqual(['cast', 'state']);
      expect(stateOnDisk(disk).castConfirmed).toBe(true);
      expect(marks(store)).toBe(1);
      expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
      restore();
    });

    /* #3784 P1 (review pass 8) — the follow-up after the 409 fails, a notes
       commit coalesces into its retry, and the retry must not carry the
       refused title back with no base: a details commit sends only the
       fields typed since the last accepted save. */
    it('P1: a notes commit made after a stale refusal does not carry the refused title in its retry', async () => {
      const { disk, store, restore } = setup();
      disk.failNext(1, isTitle);
      commit(store, 'title', 'Mine');
      await advance(600);
      disk.write('b1', 'state', { ...stateOnDisk(disk), title: 'Theirs' });
      disk.failNext(1, (_id, req) => req.slice === 'state' && !carries(req, 'title'));
      await advance(1000);
      commit(store, 'notes', 'a note');
      await advance(5000);
      expect(stateOnDisk(disk).title).toBe('Theirs');
      fullRead(store, disk);
      await advance(600);
      expect(stateOnDisk(disk)).toMatchObject({ title: 'Theirs', notes: 'a note' });
      restore();
    });

    it('P1 control: a mark on another book holds nothing', async () => {
      const { disk, store, restore } = setup();
      store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'b2' }));
      store.dispatch({ type: 'ui/confirmCast' });
      await advance(600);
      expect(stateOnDisk(disk).castConfirmed).toBe(true);
      restore();
    });

    /* #3784 review pass 9 — a details commit sends only the fields the user
       typed, and a marked book's sends are not held for its re-read. */
    const savedMeta = (store: S) =>
      (store.getState() as { bookMeta: { saved: Record<string, Record<string, unknown>> } }).bookMeta.saved.b1;

    /* P9-1 — the author that rode the refused title is not refused itself: it
       lands before the read, the read shows it, and a later commit leaves it. */
    it('P9-1a: a field that rode a stale-refused save lands before the read, and a later commit keeps it', async () => {
      const { disk, store, restore } = setup();
      disk.failNext(1, isTitle);
      store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'Mine' }));
      store.dispatch(bookMetaActions.setDraftField({ field: 'author', value: 'New Author' }));
      store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
      await advance(600);
      disk.write('b1', 'state', { ...stateOnDisk(disk), title: 'Theirs' });
      await advance(2000);
      expect(marks(store)).toBe(1);
      fullRead(store, disk);
      await advance(600);
      expect(savedMeta(store).author).toBe(stateOnDisk(disk).author);
      commit(store, 'notes', 'A note');
      await advance(600);
      expect(stateOnDisk(disk)).toMatchObject({ title: 'Theirs', author: 'New Author', notes: 'A note' });
      expect(savedMeta(store)).toMatchObject({ title: 'Theirs', author: 'New Author', notes: 'A note' });
      restore();
    });

    /* P9-1 — a retried title beside a notes commit made after a mark from a
       writer the middleware never sees: the notes commit must not replace the
       title with the value on screen. */
    it('P9-1b: a retried title still lands when a notes commit follows an outside mark', async () => {
      const { disk, store, restore } = setup();
      disk.failNext(1, isTitle);
      commit(store, 'title', 'T15');
      await advance(600);
      store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'b1' }));
      commit(store, 'notes', 'n');
      await advance(2000);
      fullRead(store, disk);
      await advance(600);
      expect(stateOnDisk(disk)).toMatchObject({ title: 'T15', notes: 'n' });
      expect(savedMeta(store)).toMatchObject({ title: 'T15', notes: 'n' });
      expect(staleToasts(store)).toHaveLength(0);
      restore();
    });

    /* P9-2 — read R1 is issued, a second mark lands while it is in flight, so
       R1 leaves the book marked and R2 clears it. */
    it('P9-2: a mark made while the re-read is in flight loses no commit', async () => {
      const { disk, store, restore } = setup();
      disk.failNext(1, isTitle);
      commit(store, 'title', 'Mine');
      await advance(600);
      disk.write('b1', 'state', { ...stateOnDisk(disk), title: 'Theirs' });
      await advance(1500);
      expect(marks(store)).toBe(1);
      commit(store, 'notes', 'A note');
      await advance(1000);
      const issuedAt = marks(store) ?? 0;
      const seq = store.dispatch(beginFullRead('b1')) as unknown as number;
      const readState = { ...stateOnDisk(disk) };
      store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'b1' }));
      store.dispatch(bookMetaActions.clearNeedsFullRead({ bookId: 'b1', upTo: issuedAt }));
      store.dispatch(dropRetainedSaves('b1', true));
      learn(store, disk.revisions('b1'), seq);
      store.dispatch(bookMetaActions.hydrateFromBookState({ bookId: 'b1', state: readState as never }));
      await advance(600);
      expect(marks(store)).toBe(2);
      fullRead(store, disk);
      await advance(3000);
      expect(stateOnDisk(disk)).toMatchObject({ title: 'Theirs', notes: 'A note' });
      expect(savedMeta(store).notes).toBe('A note');
      restore();
    });

    /* P9-3 — a commit made while the book is marked goes out then, not when
       the book is next opened, so it cannot revert a Library Edit made while
       the user was away. */
    it('P9-3 Library Edit: a commit made while marked lands at once, and a later outside edit survives the return', async () => {
      const { disk, store, restore } = setup();
      store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'b1' }));
      commit(store, 'notes', 'mine');
      await advance(100);
      store.dispatch(uiSlice.actions.goHome());
      await advance(2000);
      expect(reqs().filter((r) => r.slice === 'state')).toHaveLength(1);
      expect(stateOnDisk(disk).notes).toBe('mine');
      disk.write('b1', 'state', { ...stateOnDisk(disk), notes: 'library' });
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'cast_pending' }));
      fullRead(store, disk);
      await advance(2000);
      expect(stateOnDisk(disk).notes).toBe('library');
      expect(savedMeta(store).notes).toBe('library');
      expect(reqs().filter((r) => r.slice === 'state')).toHaveLength(1);
      restore();
    });

    /* P9-3 — the same for a confirmCast and a re-parse made while away: the
       confirm must not land on the wiped book with no base. */
    it('P9-3 re-parse: a confirmCast made while marked lands at once, and a later re-parse leaves the book unconfirmed', async () => {
      const { disk, store, restore } = setup();
      store.dispatch(bookMetaActions.markNeedsFullRead({ bookId: 'b1' }));
      store.dispatch({ type: 'ui/confirmCast' });
      await advance(600);
      store.dispatch(uiSlice.actions.goHome());
      await advance(2000);
      disk.reparse('b1');
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'cast_pending' }));
      fullRead(store, disk);
      await advance(2000);
      expect(stateOnDisk(disk).castConfirmed).toBe(false);
      expect(reqs().filter((r) => r.slice === 'state').map((r) => r.patch)).toEqual([{ castConfirmed: true }]);
      restore();
    });

    /* #3784 P2 (review pass 8) — a full read keeps a kept save that carries a
       base, for the server to judge; one with no base still goes, and a
       delete takes both. */
    it('P2 control: a full read drops a kept save with no base', async () => {
      const { disk, store, restore } = setup();
      store.dispatch(learnSliceRevisions('b1', undefined, store.dispatch(beginFullRead('b1')) as unknown as number));
      await keepConfirm(store, disk);
      store.dispatch(dropRetainedSaves('b1', true));
      expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
      expect(stateOnDisk(disk).castConfirmed).toBe(false);
      restore();
    });

    it('P2: a full read keeps a based kept save, and a delete drops it', async () => {
      const { disk, store, restore } = setup();
      await keepConfirm(store, disk);
      store.dispatch(dropRetainedSaves('b1', true));
      store.dispatch(dropRetainedSaves('b1'));
      expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
      await keepConfirm(store, disk);
      store.dispatch(dropRetainedSaves('b1', true));
      await store.dispatch(flushBookPersistence('b1'));
      expect(stateOnDisk(disk).castConfirmed).toBe(true);
      restore();
    });

    /* P2 is narrowed to the `state` slice: a full read puts the screen back to
       disk without a kept whole-slice save, so keeping it would land a roster
       the screen no longer shows (F1). */
    it('P2 scope: a full read drops a based kept cast save', async () => {
      const { disk, store, restore } = setup();
      await keepCastSave(store, disk, 'Eliza Vane');
      expect(reqs().at(-1)!.baseRevision).toEqual(disk.revision('b1', 'cast'));
      store.dispatch(dropRetainedSaves('b1', true));
      expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
      expect(castName(disk)).toBe('Eliza');
      restore();
    });

    /* Review pass 8, C1 — five correct engine rules that no test could fail. */

    /* C3 — a unit a newer build replaced during the flight is not stamped: the
       flight's 200 for V1 is lost, and V2 is a live edit, not a re-send. */
    it('C1-1: a value replaced mid-flight goes unbased after a lost response', async () => {
      const { disk, store, restore } = setup();
      disk.loseResponse(1, isTitle);
      const release = disk.hold(isTitle, { afterWrite: true });
      commit(store, 'title', 'V1');
      await advance(600);
      commit(store, 'title', 'V2');
      await advance(600);
      release();
      await advance(2000);
      expect(outcomes(disk)).toEqual(['lost', 'ok']);
      expect(reqs().at(-1)!.baseRevision?.title).toBeUndefined();
      expect(stateOnDisk(disk).title).toBe('V2');
      expect(staleToasts(store)).toHaveLength(0);
      restore();
    });

    /* C3 — the base is the revision of the FIRST failed send, never re-stamped:
       a full read during the backoff must not re-base the value on disk the
       user never saw. */
    it('C1-2: a full read during the backoff does not re-base a failed value', async () => {
      const { disk, store, restore } = setup();
      disk.failNext(2, isTitle);
      commit(store, 'title', 'Mine');
      await advance(600);
      disk.write('b1', 'state', { ...stateOnDisk(disk), title: 'Theirs' });
      learn(store, disk.revisions('b1'), store.dispatch(beginFullRead('b1')) as unknown as number);
      await advance(8000);
      expect(outcomes(disk)).toEqual(['503', '503', '409']);
      expect(stateOnDisk(disk).title).toBe('Theirs');
      expect(staleToasts(store)).toHaveLength(1);
      restore();
    });

    /* C7 — a full read drops only idle keys: an edit queued inside the read's
       window (its debounce timer still pending) is the user's newest, and goes. */
    it('C1-3: a full read leaves an edit queued inside its window, which is then sent', async () => {
      const { disk, store, restore } = setup();
      rename(store, 'Eliza X');
      store.dispatch(dropRetainedSaves('b1', true));
      await advance(600);
      expect(castName(disk)).toBe('Eliza X');
      restore();
    });

    /* C4 — a 200 teaches only the fields it carried with a defined value: a
       `series: undefined` that JSON dropped did not write the series, so its
       token may hold another tab's write the screen never showed. */
    it('C1-4: an undefined field a 200 did not carry teaches nothing, so a retried edit of it is refused', async () => {
      const { disk, store, restore } = setup();
      store.dispatch(
        bookMetaActions.hydrateFromBookState({
          bookId: 'b1',
          state: { title: 'The Northern Star', author: 'Marin Vale', prosodyEnabled: false } as never,
        }),
      );
      disk.write('b1', 'state', { ...stateOnDisk(disk), series: 'Theirs' });
      commit(store, 'title', 'X');
      await advance(600);
      expect(reqs().at(-1)!.patch).not.toHaveProperty('series');
      disk.failNext(1, (_id, req) => carries(req, 'series'));
      store.dispatch(bookMetaActions.setDraftField({ field: 'series', value: 'Mine' }));
      store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
      await advance(2000);
      expect(outcomes(disk)).toEqual(['ok', '503', '409']);
      expect(stateOnDisk(disk).series).toBe('Theirs');
      expect(staleToasts(store)).toHaveLength(1);
      restore();
    });

    /* Give-up — a rolled-back handler takes ALL its entries, including one
       built during the final attempt: the restored draft carries that typing,
       so a kept copy would land behind the user's back. */
    it('C1-5: a give-up with the book open keeps no entry typed during the final attempt', async () => {
      const { disk, store, restore } = setup();
      disk.failNext(4, isState);
      commit(store, 'title', 'T1');
      await advance(5000);
      expect(outcomes(disk)).toEqual(['503', '503', '503']);
      const release = disk.hold(isState);
      await advance(3000);
      commit(store, 'title', 'T2');
      await advance(600);
      release();
      await advance(0);
      expect(outcomes(disk)).toEqual(['503', '503', '503', '503']);
      const meta = (store.getState() as MetaState).bookMeta;
      expect(meta.saved.b1.title).toBe('The Northern Star');
      expect(meta.draft?.title).toBe('T2');
      expect(store.dispatch(flushBookPersistence('b1'))).toBeNull();
      await advance(10_000);
      expect(reqs()).toHaveLength(4);
      expect(stateOnDisk(disk).title).toBe('The Northern Star');
      restore();
    });
  });
});

/* #3916 — Confirm's entry re-read asks whether a cast save could post-date what
   it read. The query follows landedFieldsSince: stamp with beginFullRead, ask
   with the stamp. */
describe('castWrittenSince (#3916)', () => {
  const eliza = (name: string) => ({ id: 'c1', name, role: '', color: 'narrator' }) as Character;

  function makeCastStore() {
    return configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        changeLog: changeLogSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
        notifications: notificationsSlice.reducer,
      } as never,
      preloadedState: {
        ui: { stage: { kind: 'ready', bookId: 'b1', view: 'cast', currentChapterId: 3, openProfileId: null } },
        bookMeta: {
          draft: null,
          saved: {
            b1: {
              title: 'The Northern Star',
              author: 'Marin Vale',
              series: '',
              narratorCredit: 'Castwright',
              genre: null,
              publicationDate: null,
              description: null,
              notes: null,
            },
          },
          prosodyEnabled: {},
        },
      } as never,
      middleware: (gDM) => gDM().concat(persistenceMiddleware),
    });
  }
  type S = ReturnType<typeof makeCastStore>;
  const stamp = (store: S) => store.dispatch(beginFullRead('b1')) as unknown as number;
  const written = (store: S, book: string, seq: number) =>
    store.dispatch(castWrittenSince(book, seq) as never) as unknown as boolean;
  const rename = (store: S, name: string) => store.dispatch(castActions.setCharacters([eliza(name)]));

  it('is false for a book with no cast write', () => {
    const store = makeCastStore();
    expect(written(store, 'b1', stamp(store))).toBe(false);
  });

  it('is true while a cast write is queued in its debounce', async () => {
    const store = makeCastStore();
    const seq = stamp(store);
    rename(store, 'Eliza');
    expect(putBookState).not.toHaveBeenCalled();
    expect(written(store, 'b1', seq)).toBe(true);
  });

  it('is true while a cast write is in flight', async () => {
    const pending: ((v: unknown) => void)[] = [];
    putBookState.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const store = makeCastStore();
    rename(store, 'Eliza');
    await advance(500);
    expect(pending).toHaveLength(1);
    const seq = stamp(store);
    expect(written(store, 'b1', seq)).toBe(true);
    pending[0](undefined);
    await advance(0);
  });

  it('is true when a cast PUT landed after the read was stamped', async () => {
    const store = makeCastStore();
    const seq = stamp(store);
    rename(store, 'Eliza');
    await advance(500);
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(written(store, 'b1', seq)).toBe(true);
  });

  it('is false when the cast PUT landed before the read was stamped', async () => {
    const store = makeCastStore();
    rename(store, 'Eliza');
    await advance(500);
    expect(putBookState).toHaveBeenCalledTimes(1);
    const seq = stamp(store);
    expect(written(store, 'b1', seq)).toBe(false);
  });

  it('treats a landing at exactly the stamp as seen, not written since (boundary)', async () => {
    const store = makeCastStore();
    rename(store, 'Eliza');
    await advance(500);
    expect(putBookState).toHaveBeenCalledTimes(1);
    /* The landing took the clock's tick N; the next stamp is N + 1. */
    const landingTick = stamp(store) - 1;
    expect(written(store, 'b1', landingTick - 1)).toBe(true);
    expect(written(store, 'b1', landingTick)).toBe(false);
  });

  it('ignores a landed state-slice write and another book’s cast write', async () => {
    const store = makeCastStore();
    const seq = stamp(store);
    store.dispatch(bookMetaActions.setDraftField({ field: 'title', value: 'T1' }));
    store.dispatch(bookMetaActions.commitDraft({ bookId: 'b1' }));
    await advance(500);
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect((putBookState.mock.calls[0][1] as { slice: string }).slice).toBe('state');
    expect(written(store, 'b1', seq)).toBe(false);

    rename(store, 'Eliza');
    await advance(500);
    expect(written(store, 'b1', seq)).toBe(true);
    expect(written(store, 'b2', seq)).toBe(false);
  });

  /* A save given up on after its retries is KEPT: an idle outbox entry, no
     timer and no flight. It is the only thing the outbox clause sees. */
  it('is true for a cast save kept after its retries ran out (idle outbox entry)', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeCastStore();
    rename(store, 'Eliza');
    await advance(20000);
    const seq = stamp(store);
    expect(written(store, 'b1', seq)).toBe(true);
    err.mockRestore();
  });

  it('is false once the full read let go of the kept save (dropRetainedSaves onFullRead)', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeCastStore();
    rename(store, 'Eliza');
    await advance(20000);
    const seq = stamp(store);
    expect(written(store, 'b1', seq)).toBe(true);
    store.dispatch(dropRetainedSaves('b1', true) as never);
    expect(written(store, 'b1', seq)).toBe(false);
    err.mockRestore();
  });
});

describe('persistenceMiddleware — the cast gate (plan 291, #4031)', () => {
  const ROUTE_BACKED = ['cast/applyAddAlias', 'cast/applyRepointAlias'];
  const readOnly = (overrides: Record<string, unknown> = {}) =>
    baseState({ cast: { characters: [{ id: 'halloran' }], analysisEra: { 'book-1': { epoch: 1 } } }, ...overrides });
  const dispatched = (store: ReturnType<typeof makeStore>) =>
    (store.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
  const toastsOf = (store: ReturnType<typeof makeStore>) =>
    dispatched(store)
      .filter((a) => a?.type === notificationsSlice.actions.pushToast.type)
      .reduce(notificationsSlice.reducer, notificationsSlice.getInitialState()).toasts;

  it('while read-only every non-route-backed cast rule builds nothing and raises one deduped toast', async () => {
    const store = makeStore(readOnly());
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const rules = PERSISTED_ACTION_TYPES.filter((t) => t.startsWith('cast/') && !ROUTE_BACKED.includes(t));
    expect(rules.length).toBeGreaterThan(5);
    for (const type of rules) mw({ type });
    await advance(5000);
    expect(putBookState).not.toHaveBeenCalled();
    expect(mw(castWrittenSince('book-1', 0))).toBe(false);
    const pushes = dispatched(store).filter((a) => a?.type === notificationsSlice.actions.pushToast.type);
    expect(pushes).toHaveLength(rules.length);
    const toasts = toastsOf(store);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ message: "Re-analysis running — that change wasn't saved", dedupeKey: 'cast-read-only' });
  });

  it('a decline a route already saved (meta.routeBacked) is silent while read-only; a local one toasts (R31)', async () => {
    for (const routeBacked of [true, false]) {
      const store = makeStore(readOnly());
      const mw = persistenceMiddleware(store)(vi.fn((x) => x));
      mw({ type: 'cast/declineMatch', payload: 'halloran', meta: routeBacked ? { routeBacked: true } : undefined });
      await advance(5000);
      expect(putBookState).not.toHaveBeenCalled();
      expect(toastsOf(store)).toHaveLength(routeBacked ? 0 : 1);
    }
  });

  it('mirror rules of route-backed writes raise no toast while read-only', async () => {
    const store = makeStore(readOnly());
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    for (const type of ROUTE_BACKED) mw({ type });
    await advance(5000);
    expect(putBookState).not.toHaveBeenCalled();
    expect(toastsOf(store)).toHaveLength(0);
  });

  it('a manuscript rule builds nothing while the book is read-only and raises the one read-only toast (#4098)', async () => {
    const store = makeStore(readOnly());
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    mw({ type: 'manuscript/setSentenceCharacter' });
    await advance(600);
    expect(putBookState).not.toHaveBeenCalled();
    const toasts = toastsOf(store);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ dedupeKey: 'cast-read-only' });
    /* Control: not read-only, the same action sends one manuscript PUT. */
    putBookState.mockReset();
    const free = makeStore(baseState());
    const mw2 = persistenceMiddleware(free)(vi.fn((x) => x));
    mw2({ type: 'manuscript/setSentenceCharacter' });
    await advance(600);
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(putBookState.mock.calls[0][1].slice).toBe('manuscript');
  });

  it('the chapter-restructure mirror is silent while read-only (#4098)', async () => {
    const store = makeStore(readOnly());
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    mw({ type: 'manuscript/applyChapterRestructure' });
    await advance(5000);
    expect(putBookState).not.toHaveBeenCalled();
    expect(toastsOf(store)).toHaveLength(0);
  });

  it('a 409 book_busy manuscript PUT toasts, latches the era and starts one re-hydrate (#4098)', async () => {
    const sentence = 'This book is busy (analysis). Its manuscript is read-only until the analysis finishes, so this change was not saved.';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const listed of [true, false]) {
      putBookState.mockReset();
      rejectCapped(Object.assign(new Error(`Book state PUT failed (409): ${sentence}`), { code: 'book_busy' }));
      const state: Record<string, unknown> = baseState();
      const store = makeStore(state);
      const mw = persistenceMiddleware(store)(vi.fn((x) => x));
      mw({ type: 'manuscript/setSentenceCharacter' });
      if (listed) state.bookBusy = { busyByBook: { 'book-1': ['analysis'] } };
      mw(flushBookPersistence('book-1'));
      await advance(20000);
      expect(putBookState).toHaveBeenCalledTimes(1);
      const toasts = toastsOf(store);
      expect(toasts).toHaveLength(1);
      expect(toasts[0].dedupeKey).toBe(listed ? 'cast-read-only' : 'manuscript-persist-busy:book-1');
      expect(toasts[0].message).toBe(listed ? "Re-analysis running — that change wasn't saved" : sentence);
      const acts = dispatched(store);
      expect(acts.filter((a) => a?.type === castActions.latchAnalysisEra.type)).toEqual([
        castActions.latchAnalysisEra({ bookId: 'book-1' }),
      ]);
      expect(acts.filter((a) => a?.type === 'bookBusy/requestCastRehydrate')).toEqual([
        { type: 'bookBusy/requestCastRehydrate', payload: 'book-1' },
      ]);
    }
    err.mockRestore();
  });

  it.each([
    ['a later non-rise flush drops it with the toast', false],
    ["the gate's rise flush (sendKeptCast) still sends it once", true],
  ])('a kept manuscript save while read-only: %s (#4098)', async (_name, rise) => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const state: Record<string, unknown> = baseState();
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    mw({ type: 'manuscript/setSentenceCharacter' });
    await advance(600);
    await advance(20000);
    expect(putBookState).toHaveBeenCalledTimes(4);
    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    state.cast = { characters: [{ id: 'halloran' }], analysisEra: { 'book-1': { epoch: 1 } } };
    mw(flushBookPersistence('book-1', rise ? { sendKeptCast: true } : undefined));
    await advance(20000);
    if (rise) {
      expect(putBookState).toHaveBeenCalledTimes(1);
      expect(putBookState.mock.calls[0][1].slice).toBe('manuscript');
    } else {
      expect(putBookState).not.toHaveBeenCalled();
      expect(toastsOf(store).map((t: { dedupeKey?: string }) => t.dedupeKey)).toContain('cast-read-only');
      mw(flushBookPersistence('book-1'));
      await advance(20000);
      expect(putBookState).not.toHaveBeenCalled();
    }
    err.mockRestore();
  });

  it('a manuscript save given up while the gate is up is dropped with the read-only toast alone (#4098, review pass 1)', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const state: Record<string, unknown> = baseState();
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    mw({ type: 'manuscript/setSentenceCharacter' });
    await advance(600);
    state.cast = { characters: [{ id: 'halloran' }], analysisEra: { 'book-1': { epoch: 1 } } };
    await advance(20000);
    expect(putBookState).toHaveBeenCalledTimes(4);
    /* One discarded edit, one toast: the read-only one, never "could not be saved". */
    expect(toastsOf(store).map((t: { dedupeKey?: string }) => t.dedupeKey)).toEqual(['cast-read-only']);
    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    mw(flushBookPersistence('book-1'));
    await advance(20000);
    expect(putBookState).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it.each([
    ['kept before the gate rose', false],
    ['given up while the gate was up', true],
  ])('a kept cast save never lands after the run — %s', async (_name, gateDuringRetries) => {
    /* Round 1 Minor 1 (ruling) — the run's rows win: a kept cast unit is
       dropped with the read-only toast, never re-sent by a later flush. The
       gate's rise flush is the one exception (C1). */
    putBookState.mockRejectedValue(new Error('Book state PUT failed (503): down'));
    const state: Record<string, unknown> = baseState();
    const store = makeStore(state);
    const mw = persistenceMiddleware(store)(vi.fn((x) => x));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const gate = (on: boolean) => {
      state.cast = { characters: [{ id: 'halloran' }], analysisEra: on ? { 'book-1': { epoch: 1 } } : {} };
    };
    mw({ type: 'cast/setCharacters' });
    await advance(600);
    if (gateDuringRetries) gate(true);
    await advance(20000);
    expect(putBookState).toHaveBeenCalledTimes(4);
    putBookState.mockReset();
    putBookState.mockResolvedValue(undefined);
    /* A flush while read-only (any flush but the gate's rise flush, which sends a kept
       unit and lets the server answer: PR #4103 pass 1 C1, cast-gate.test.ts "B3 kept"),
       then the job ends and the re-hydrate flushes. */
    gate(true);
    mw(flushBookPersistence('book-1'));
    await advance(1000);
    gate(false);
    mw(flushBookPersistence('book-1'));
    mw({ type: 'ui/somethingElse' });
    await advance(20000);
    expect(putBookState).not.toHaveBeenCalled();
    expect(mw(castWrittenSince('book-1', Number.MAX_SAFE_INTEGER))).toBe(false);
    expect(toastsOf(store).map((t: { dedupeKey?: string }) => t.dedupeKey)).toContain('cast-read-only');
    err.mockRestore();
  });

  it('the 409 branch keys on the code, never the sentence', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cases = [
      { code: 'book_busy', sentence: 'Something else is holding it.', busy: true },
      { code: 'book_path_taken', sentence: 'This book is busy being analysed.', busy: false },
    ];
    for (const c of cases) {
      putBookState.mockReset();
      rejectCapped(Object.assign(new Error(`Book state PUT failed (409): ${c.sentence}`), { code: c.code }));
      const store = makeStore(baseState());
      const mw = persistenceMiddleware(store)(vi.fn((x) => x));
      mw({ type: 'cast/setCharacters' });
      mw(flushBookPersistence('book-1'));
      await advance(20000);
      const acts = dispatched(store);
      expect(acts.filter((a) => a?.type === castActions.latchAnalysisEra.type)).toHaveLength(c.busy ? 1 : 0);
      expect(acts.filter((a) => a?.type === 'bookBusy/requestCastRehydrate')).toHaveLength(c.busy ? 1 : 0);
    }
    err.mockRestore();
  });

  it('a 409 book_busy cast PUT toasts, latches the era and starts one re-hydrate', async () => {
    const busyErr = () =>
      Object.assign(new Error('Book state PUT failed (409): This book is being analysed. Wait for it to finish.'), {
        code: 'book_busy',
      });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const listed of [true, false]) {
      putBookState.mockReset();
      rejectCapped(busyErr());
      const state: Record<string, unknown> = baseState();
      const store = makeStore(state);
      const mw = persistenceMiddleware(store)(vi.fn((x) => x));
      mw({ type: 'cast/setCharacters' });
      /* The unit was queued before this tab saw the analysis; a busy reply
         listing it may land while the PUT is out. */
      if (listed) state.bookBusy = { busyByBook: { 'book-1': ['analysis'] } };
      const waited = mw(flushBookPersistence('book-1')) as unknown as Promise<BookFlushOutcome>;
      await advance(20000);
      await expect(waited).resolves.toEqual({ failedSlices: ['cast'] });
      /* Dropped, never re-sent. */
      expect(putBookState).toHaveBeenCalledTimes(1);
      expect(mw(castWrittenSince('book-1', Number.MAX_SAFE_INTEGER))).toBe(false);
      const toasts = toastsOf(store);
      expect(toasts).toHaveLength(1);
      expect(toasts[0].message).toBe(
        listed ? "Re-analysis running — that change wasn't saved" : 'This book is being analysed. Wait for it to finish.',
      );
      const acts = dispatched(store);
      expect(acts.filter((a) => a?.type === castActions.latchAnalysisEra.type)).toEqual([
        castActions.latchAnalysisEra({ bookId: 'book-1' }),
      ]);
      expect(acts.filter((a) => a?.type === 'bookBusy/requestCastRehydrate')).toEqual([
        { type: 'bookBusy/requestCastRehydrate', payload: 'book-1' },
      ]);
    }
    err.mockRestore();
  });
});

describe('persistenceMiddleware — a copied voice (#6243)', () => {
  it('saves nothing for cast/mirrorCopiedVoice', async () => {
    const next = vi.fn((x) => x);
    const action = castActions.mirrorCopiedVoice({
      characterId: 'halloran',
      row: { id: 'halloran' } as Character,
    });
    persistenceMiddleware(makeStore(baseState()))(next)(action);
    await advance(5000);
    expect(putBookState).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });
});

/* #7044 — `restructure_pending` is temporary: the change is kept and re-sent, and
   when the server has finished the chapter change it answers `stale_revision`. */
describe('a save the server cannot take yet is kept and explained (#7044)', () => {
  const SENTENCE = 'The last chapter change is unfinished. Try again in a moment.';
  const pending = () =>
    Object.assign(new Error(`Book state PUT failed (409): ${SENTENCE}`), { code: 'restructure_pending' });
  const stale = () =>
    Object.assign(new Error('Book state PUT failed (409): stale'), { code: 'stale_revision', fields: [] });

  function setup() {
    const store = configureStore({
      reducer: {
        manuscript: manuscriptSlice.reducer,
        ui: uiSlice.reducer,
        notifications: notificationsSlice.reducer,
        cast: (s: unknown = { characters: [] }) => s,
        changeLog: (s: unknown = { events: [] }) => s,
        bookMeta: bookMetaSlice.reducer,
      } as never,
      preloadedState: {
        ui: { stage: { kind: 'ready', bookId: 'b1', view: 'cast', currentChapterId: 3, openProfileId: null } },
        manuscript: {
          ...manuscriptSlice.getInitialState(),
          sentences: [{ id: 1, chapterId: 3, text: 'Hello.', characterId: 'narrator' }],
        },
        bookMeta: {
          draft: null,
          saved: { b1: { title: 'The Northern Star' }, b2: { title: 'Another Book' } },
          prosodyEnabled: {},
        },
      } as never,
      middleware: (gDM) => gDM().concat(persistenceMiddleware),
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    return { store, restore: () => err.mockRestore() };
  }
  type S = ReturnType<typeof setup>['store'];
  const edit = (store: S) =>
    store.dispatch(manuscriptActions.setSentenceText({ chapterId: 3, sentenceId: 1, text: 'Hello there.' }));
  const toasts = (store: S) =>
    (store.getState() as { notifications: { toasts: { dedupeKey?: string; message: string }[] } }).notifications
      .toasts;
  const flush = (store: S) =>
    store.dispatch(flushBookPersistence('b1')) as unknown as Promise<BookFlushOutcome> | null;

  it('re-sends after restructure_pending, then takes the stale_revision answer', async () => {
    const { store, restore } = setup();
    putBookState.mockRejectedValueOnce(pending()).mockRejectedValueOnce(stale());
    edit(store);
    await advance(500 + 1000);

    expect(putBookState).toHaveBeenCalledTimes(2);
    expect(putBookState.mock.calls[1][1].patch).toEqual(putBookState.mock.calls[0][1].patch);
    expect(toasts(store).map((t) => t.dedupeKey)).toEqual([
      'book-persist-restructure:b1',
      'book-persist-stale:b1',
    ]);
    expect(
      (store.getState() as { bookMeta: { needsFullRead?: Record<string, number> } }).bookMeta.needsFullRead?.b1,
    ).toBeGreaterThan(0);
    expect(flush(store)).toBeNull();
    restore();
  });

  it('after three restructure_pending answers there is one toast and the change is still queued', async () => {
    const { store, restore } = setup();
    rejectCapped(pending());
    edit(store);
    await advance(500 + 1000 + 2000);

    expect(putBookState).toHaveBeenCalledTimes(3);
    expect(toasts(store).map((t) => t.message)).toEqual([
      `Your changes to "The Northern Star" aren't saved yet. ${SENTENCE}`,
    ]);
    expect(flush(store)).not.toBeNull();
    await vi.runAllTimersAsync();
    restore();
  });

  it('once the retries run out it keeps the change and never blames the connection', async () => {
    const { store, restore } = setup();
    putBookState.mockRejectedValue(pending());
    store.dispatch(
      manuscriptActions.setSentencesCharacterBulk({
        keys: [{ chapterId: 3, sentenceId: 1 }],
        characterId: 'halloran',
        targetLabel: 'Halloran',
      }),
    );
    await advance(500 + 7000);

    expect(putBookState).toHaveBeenCalledTimes(4);
    expect(toasts(store).map((t) => t.dedupeKey)).toEqual(['book-persist-restructure:b1']);
    putBookState.mockResolvedValue(undefined);
    await expect(flush(store)).resolves.toEqual({ failedSlices: [] });
    expect(putBookState).toHaveBeenCalledTimes(5);
    restore();
  });

  /* #6933 -- red when: the page drops the save, says the refusal again on each re-send, or
     marks the book as after a failed chapter change. */
  it('sentences_unreadable: said once, and the save is sent again and lands', async () => {
    const { store, restore } = setup();
    const hidden = Object.assign(new Error(`Book state PUT failed (409): ${SENTENCE}`), {
      code: 'sentences_unreadable',
    });
    putBookState.mockRejectedValue(hidden);
    edit(store);
    await advance(500 + 7000);

    expect(putBookState).toHaveBeenCalledTimes(4);
    expect(toasts(store).map((t) => t.message)).toEqual([
      `Your changes to "The Northern Star" aren't saved yet. ${SENTENCE}`,
    ]);
    expect(store.dispatch(hasFailedChapterChange('b1'))).toBe(false);
    putBookState.mockResolvedValue(undefined);
    await expect(flush(store)).resolves.toEqual({ failedSlices: [] });
    expect(putBookState).toHaveBeenCalledTimes(5);
    expect(putBookState.mock.calls[4][1].patch).toEqual(putBookState.mock.calls[0][1].patch);
    expect(flush(store)).toBeNull();
    restore();
  });

  it('after the user opens another book the toast names the right one and nothing goes to the other', async () => {
    const { store, restore } = setup();
    putBookState.mockRejectedValue(pending());
    edit(store);
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' } as never));
    await advance(7000);

    expect(putBookState.mock.calls.map((c) => c[0])).toEqual(['b1', 'b1', 'b1', 'b1']);
    expect(toasts(store)).toHaveLength(1);
    expect(toasts(store)[0].message).toContain('"The Northern Star"');
    expect(flush(store)).not.toBeNull();
    await vi.runAllTimersAsync();
    restore();
  });

  it('is said once per pending change, and again after a save got through or the book changed', async () => {
    const { store, restore } = setup();
    let said = 0;
    /* The user closes each message as it appears, so a repeat would show. */
    store.subscribe(() => {
      for (const t of toasts(store)) {
        if (t.dedupeKey !== 'book-persist-restructure:b1') continue;
        said++;
        store.dispatch(notificationsSlice.actions.dismissToast((t as unknown as { id: string }).id));
      }
    });
    putBookState.mockRejectedValue(pending());
    edit(store);
    await advance(500 + 7000);
    edit(store);
    await advance(500 + 7000);
    expect(said).toBe(1);

    putBookState.mockReset().mockResolvedValue(undefined);
    edit(store);
    await advance(500);
    putBookState.mockRejectedValue(pending());
    edit(store);
    await advance(500 + 7000);
    expect(said).toBe(2);

    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' } as never));
    await advance(7000);
    const afterLeaving = said;
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'complete' } as never));
    flush(store);
    await advance(7000);
    expect(afterLeaving).toBe(3);
    await vi.runAllTimersAsync();
    restore();
  });

  it('a change the server has finished since ends it: the next pending one is said again', async () => {
    const { store, restore } = setup();
    putBookState.mockRejectedValueOnce(pending()).mockRejectedValueOnce(stale());
    edit(store);
    await advance(500 + 1000);
    store.dispatch(notificationsSlice.actions.dismissByKey('book-persist-restructure:b1'));
    putBookState.mockRejectedValueOnce(pending()).mockResolvedValue(undefined);
    edit(store);
    await advance(500 + 1000);
    expect(toasts(store).filter((t) => t.dedupeKey === 'book-persist-restructure:b1')).toHaveLength(1);
    restore();
  });

  it('any other refusal is still dropped after one send', async () => {
    const { store, restore } = setup();
    rejectCapped(
      Object.assign(new Error('Book state PUT failed (409): no'), { code: 'take_repair_pending' }),
    );
    edit(store);
    await advance(500 + 7000);

    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(toasts(store)).toEqual([]);
    expect(flush(store)).toBeNull();
    restore();
  });
});

/* #7044 — after a chapter change failed on this page, every sentence send carries the
   tokens the page read, the first one included, until the sentences are read again. */
describe('a failed chapter change bases every sentence save (#7044)', () => {
  const tok = (rev: string) => ({ sentences: rev, mergedAwayKeys: `${rev}-m` });
  const stale = () =>
    Object.assign(new Error('Book state PUT failed (409): stale'), {
      code: 'stale_revision',
      fields: ['sentences'],
    });

  function setup() {
    const store = configureStore({
      reducer: {
        manuscript: manuscriptSlice.reducer,
        ui: uiSlice.reducer,
        notifications: notificationsSlice.reducer,
        cast: (s: unknown = { characters: [] }) => s,
        changeLog: (s: unknown = { events: [] }) => s,
        bookMeta: bookMetaSlice.reducer,
      } as never,
      preloadedState: {
        ui: { stage: { kind: 'ready', bookId: 'b1', view: 'cast', currentChapterId: 3, openProfileId: null } },
        manuscript: {
          ...manuscriptSlice.getInitialState(),
          sentences: [{ id: 1, chapterId: 3, text: 'Hello.', characterId: 'narrator' }],
        },
        bookMeta: { draft: null, saved: { b1: { title: 'The Northern Star' } }, prosodyEnabled: {} },
      } as never,
      middleware: (gDM) => gDM().concat(persistenceMiddleware),
    });
    return store;
  }
  type S = ReturnType<typeof setup>;
  const edit = (store: S, text = 'Hello there.') =>
    store.dispatch(manuscriptActions.setSentenceText({ chapterId: 3, sentenceId: 1, text }));
  const stamp = (store: S) => store.dispatch(beginFullRead('b1')) as unknown as number;
  const read = (store: S, rev: string, readSeq = stamp(store), only?: 'manuscript'[]) =>
    store.dispatch(learnSliceRevisions('b1', { manuscript: tok(rev) }, readSeq, only));
  const fail = (store: S) => store.dispatch(noteFailedChapterChange('b1'));
  const base = (call: number) => putBookState.mock.calls[call][1].baseRevision;

  it('the first send carries the tokens the page had', async () => {
    const store = setup();
    read(store, 'rev1');
    fail(store);
    edit(store);
    await advance(500);
    expect(base(0)).toEqual(tok('rev1'));
  });

  it('a save already queued carries them too', async () => {
    const store = setup();
    read(store, 'rev1');
    edit(store);
    fail(store);
    await advance(500);
    expect(base(0)).toEqual(tok('rev1'));
  });

  it('so does a newer edit that replaces a kept save', async () => {
    const store = setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    read(store, 'rev1');
    fail(store);
    rejectCapped(new Error('Book state PUT failed (503): down'));
    edit(store);
    await advance(500 + 7000);
    putBookState.mockReset().mockResolvedValue(undefined);
    edit(store, 'Newer.');
    await advance(500);
    expect(base(0)).toEqual(tok('rev1'));
    err.mockRestore();
  });

  it('stale_revision: one toast, the book is marked to be read again, nothing stays queued', async () => {
    const store = setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    read(store, 'rev1');
    fail(store);
    putBookState.mockRejectedValueOnce(stale());
    edit(store);
    await advance(500 + 7000);
    const state = store.getState() as {
      notifications: { toasts: unknown[] };
      bookMeta: { needsFullRead?: Record<string, number> };
    };
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(state.notifications.toasts).toHaveLength(1);
    expect(state.bookMeta.needsFullRead?.b1).toBeGreaterThan(0);
    expect(store.dispatch(flushBookPersistence('b1') as never)).toBeNull();
    err.mockRestore();
  });

  /* The page was told a change is unfinished: a server start may finish it at any time. */
  it('a restructure_pending answer marks the page: a later edit carries the revision', async () => {
    const store = setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    read(store, 'rev1');
    rejectCapped(
      Object.assign(new Error('Book state PUT failed (409): unfinished'), { code: 'restructure_pending' }),
    );
    edit(store);
    await advance(500 + 7000);
    expect(base(0)).toBeUndefined();
    putBookState.mockReset().mockResolvedValue(undefined);
    edit(store, 'Newer.');
    await advance(500);
    expect(base(0)).toEqual(tok('rev1'));
    err.mockRestore();
  });

  it('after a full read the next first send carries no base', async () => {
    const store = setup();
    read(store, 'rev1');
    fail(store);
    read(store, 'rev2');
    edit(store);
    await advance(500);
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(base(0)).toBeUndefined();
  });

  it('a save queued before that full read keeps the old base', async () => {
    const store = setup();
    read(store, 'rev1');
    fail(store);
    edit(store);
    read(store, 'rev2');
    await advance(500);
    expect(base(0)).toEqual(tok('rev1'));
  });

  it('a token-only read changes neither the mark nor the base', async () => {
    const store = setup();
    read(store, 'rev1');
    fail(store);
    edit(store);
    read(store, 'rev2', stamp(store), ['manuscript']);
    putBookState.mockResolvedValue({ revision: tok('saved') });
    await advance(500);
    edit(store, 'Again.');
    await advance(500);
    expect(base(0)).toEqual(tok('rev1'));
    /* The mark stands: the next save is based on what the first one wrote. */
    expect(base(1)).toEqual(tok('saved'));
  });

  it('a full read issued before the failure does not end the mark', async () => {
    const store = setup();
    read(store, 'rev1');
    const early = stamp(store);
    fail(store);
    read(store, 'rev1', early);
    edit(store);
    await advance(500);
    expect(base(0)).toEqual(tok('rev1'));
  });

  /* A save that had to finish a chapter change is refused: the page's sentences are the old
     ones until its read is on screen. The refusal of a save without a revision names every
     field; the page has none to match them with. */
  describe('a refused save marks the page until its sentences are read again', () => {
    let err: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      err = vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => err.mockRestore());

    it('an edit made before that read is on screen carries the old revision, and so does a third', async () => {
      const store = setup();
      read(store, 'rev1');
      putBookState.mockRejectedValue(stale());
      edit(store);
      await advance(500);
      expect(base(0)).toBeUndefined();
      edit(store, 'Newer.');
      await advance(500);
      expect(base(1)).toEqual(tok('rev1'));
      edit(store, 'Newest.');
      await advance(500);
      expect(base(2)).toEqual(tok('rev1'));
      /* The read lands: the next edit is a first send again. */
      putBookState.mockResolvedValue(undefined);
      read(store, 'rev2');
      edit(store, 'After.');
      await advance(500);
      expect(base(3)).toBeUndefined();
    });

    it('an edit made while the first save is under way carries it too', async () => {
      const store = setup();
      read(store, 'rev1');
      let refuse!: (e: unknown) => void;
      putBookState.mockReturnValueOnce(new Promise((_r, reject) => (refuse = reject)));
      edit(store);
      await advance(500);
      edit(store, 'Newer.');
      putBookState.mockRejectedValue(stale());
      refuse(stale());
      await advance(500);
      expect(putBookState).toHaveBeenCalledTimes(2);
      expect(base(1)).toEqual(tok('rev1'));
    });

    /* A re-send carries a revision, so its refusal names what moved. */
    it('so does an edit after a refused save that carried a revision', async () => {
      const store = setup();
      read(store, 'rev1');
      putBookState.mockRejectedValueOnce(new Error('Failed to fetch')).mockRejectedValue(stale());
      edit(store);
      await advance(500 + 1000);
      expect(base(1)).toEqual(tok('rev1'));
      edit(store, 'Newer.');
      await advance(500);
      expect(base(2)).toEqual(tok('rev1'));
    });

    it('a refused cast save leaves the sentence saves as they were', async () => {
      const store = setup();
      read(store, 'rev1');
      putBookState.mockRejectedValueOnce(stale()).mockResolvedValue(undefined);
      store.dispatch({ type: 'cast/setCharacters' });
      await advance(500);
      edit(store);
      await advance(500);
      expect(putBookState.mock.calls.map((c) => c[1].slice)).toEqual(['cast', 'manuscript']);
      expect(base(1)).toBeUndefined();
    });
  });

  it("another book's failed change leaves this book's save as it was", async () => {
    const store = setup();
    read(store, 'rev1');
    store.dispatch(noteFailedChapterChange('b2'));
    edit(store);
    await advance(500);
    expect(Object.keys(putBookState.mock.calls[0][1]).sort()).toEqual(['patch', 'slice']);
  });
});
