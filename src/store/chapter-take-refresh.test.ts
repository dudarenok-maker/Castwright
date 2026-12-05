/* #5034 — after a `take_details_pending` frame the new take is live, so the
   chapter's audio is re-read from disk. api.getChapterAudio is mocked. */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { configureStore, type Middleware } from '@reduxjs/toolkit';

const { getChapterAudioSpy } = vi.hoisted(() => ({ getChapterAudioSpy: vi.fn() }));
vi.mock('../lib/api', () => ({ api: { getChapterAudio: getChapterAudioSpy } }));

import { chaptersActions, chaptersSlice } from './chapters-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { holdChapterRows } from './loaded-book-slice.test-helpers';
import { refreshChapterAfterPendingTake } from './chapter-take-refresh';
import type { AppDispatch, RootState } from './index';
import { isChapterStaleFromReassign } from '../lib/stale-chapters';
import type { Chapter, ChangeLogEvent } from '../lib/types';

const RENDERED_AT = '2026-12-01T10:00:00.000Z';

const row = (id: number, title: string): Chapter =>
  ({
    id,
    title,
    duration: '2:00',
    state: 'done',
    progress: 1,
    characters: { castor: 'done' },
    phase: null,
    audioRenderedAt: RENDERED_AT,
  }) as Chapter;

const dispatched: string[] = [];

const recorder: Middleware = () => (next) => (action) => {
  dispatched.push((action as { type: string }).type);
  return next(action);
};

function makeStore() {
  const store = configureStore({
    reducer: { chapters: chaptersSlice.reducer, loadedBook: loadedBookSlice.reducer },
    preloadedState: {
      chapters: { ...chaptersSlice.getInitialState(), chapters: [row(1, 'One'), row(2, 'Two')] },
    },
    middleware: (getDefault) => getDefault().concat(recorder),
  });
  holdChapterRows(store, 'bk1');
  dispatched.length = 0;
  return store;
}

function run(store: ReturnType<typeof makeStore>) {
  return refreshChapterAfterPendingTake('bk1', 2)(
    store.dispatch as unknown as AppDispatch,
    store.getState as unknown as () => RootState,
  );
}

describe('refreshChapterAfterPendingTake', () => {
  beforeEach(() => {
    getChapterAudioSpy.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stamps the row with the re-read duration and a fresh renderedAt', async () => {
    getChapterAudioSpy.mockResolvedValue({ durationSec: 185 });
    const store = makeStore();

    await run(store);

    expect(getChapterAudioSpy).toHaveBeenCalledWith({ bookId: 'bk1', chapterId: 2 });
    expect(dispatched).toEqual([chaptersActions.markChapterAudioUpdated.type]);
    const [one, two] = store.getState().chapters.chapters;
    expect(two.duration).toBe('03:05');
    expect(two.audioRenderedAt).toBe('2026-12-05T00:00:00.000Z');
    expect(two.audioRenderedAt).not.toBe(RENDERED_AT);
    expect(one.duration).toBe('2:00');
    expect(one.audioRenderedAt).toBe(RENDERED_AT);
  });

  it('a row not stale before a pending re-render is not stale after it', async () => {
    getChapterAudioSpy.mockResolvedValue({ durationSec: 185 });
    const store = makeStore();
    const events = [
      {
        id: 1,
        at: '2026-12-01T09:00:00.000Z',
        ts: '',
        date: 'earlier',
        type: 'boundary_move',
        title: '',
        note: '',
        chapterId: 2,
      },
    ] as ChangeLogEvent[];
    expect(isChapterStaleFromReassign(store.getState().chapters.chapters[1], events)).toBe(false);

    await run(store);

    const two = store.getState().chapters.chapters[1];
    expect(isChapterStaleFromReassign(two, events)).toBe(false);
    expect(Number.isNaN(new Date(two.audioRenderedAt as string).getTime())).toBe(false);
  });

  it('dispatches nothing when the loaded book changed during the read', async () => {
    let resolve!: (audio: { durationSec: number }) => void;
    getChapterAudioSpy.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const store = makeStore();

    const pending = run(store);
    holdChapterRows(store, 'bk2');
    dispatched.length = 0;
    resolve({ durationSec: 185 });
    await pending;

    expect(dispatched).toEqual([]);
    const two = store.getState().chapters.chapters[1];
    expect(two.duration).toBe('2:00');
    expect(two.audioRenderedAt).toBe(RENDERED_AT);
  });

  it('resolves and dispatches nothing when the read fails', async () => {
    getChapterAudioSpy.mockRejectedValue(new Error('offline'));
    const store = makeStore();

    await expect(run(store)).resolves.toBeUndefined();

    expect(dispatched).toEqual([]);
    expect(store.getState().chapters.chapters[1].audioRenderedAt).toBe(RENDERED_AT);
  });
});
