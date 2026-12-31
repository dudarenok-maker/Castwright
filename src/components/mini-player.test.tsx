/* MiniPlayer chapter switch — regression for the "preview stalls when you
   click a different chapter" bug.

   Before the fix, Effect 1 fired off a fetch for the new chapter but left
   `audio` state holding the previous chapter's URL. Because Effect 2 only
   re-runs when audio.url changes, the <audio> element kept playing chapter
   A's MP3 while the UI showed chapter B, until B's metadata fetch resolved.
   On a slow/erroring backend that window could feel like a stalled click.

   The fix resets audio={url:null,...} synchronously inside Effect 1 so
   Effect 2 immediately strips the element's src and stops playback. */

import type React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, act, fireEvent, screen, within } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { MiniPlayer, makeSessionId } from './mini-player';
import type { Chapter, ChapterAudio } from '../lib/types';
import { listenProgressSlice } from '../store/listen-progress-slice';
import { settingsSlice } from '../store/settings-slice';

/* Plan 53 — every MiniPlayer render now needs a Redux store
   because the component reads/writes the listen-progress slice for
   per-book playbackRate + markers. A fresh store per render keeps
   the existing chapter-switch + plan-47 specs hermetic.
   fe-23/fe-24 — the settings slice carries auto-advance + the skip
   deltas; including it lets the continuity specs flip those without
   relying on the optional-chained defaults. */
function makeStore() {
  return configureStore({
    reducer: {
      listenProgress: listenProgressSlice.reducer,
      settings: settingsSlice.reducer,
    },
  });
}

function renderPlayer(ui: React.ReactElement) {
  return render(<Provider store={makeStore()}>{ui}</Provider>);
}

/* Convenience helper for tests that only need to vary the chapter + a few
   MiniPlayer props. `chapterOverrides` patches chapter1; `playerOverrides`
   passes extra props to <MiniPlayer> (e.g. autoSeekToIssues). */
function renderMiniPlayer(
  chapterOverrides: Partial<Chapter>,
  playerOverrides: Record<string, unknown> = {},
) {
  const chapter: Chapter = { ...chapter1, ...chapterOverrides };
  return render(
    <Provider store={makeStore()}>
      <MiniPlayer
        chapter={chapter}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
        {...playerOverrides}
      />
    </Provider>,
  );
}

/* vi.hoisted lets us create a vi.fn() that's available inside the vi.mock
   factory (which is hoisted to the top of the file before imports). The
   default pendingByChapter-based implementation is set in beforeEach so
   existing tests keep using resolveChapter(); jump-to-issue tests override
   with mockResolvedValue(audioWithIssues). */
const { getChapterAudioFn } = vi.hoisted(() => ({
  getChapterAudioFn: vi.fn<
    (args: { chapterId: number; bookId: string; duration: string }) => Promise<unknown>
  >(),
}));

type Resolver = (meta: ChapterAudio) => void;
const pendingByChapter = new Map<number, Resolver>();
const getChapterAudioMock = vi.fn();
/* Plan 47 — listen-progress mocks. Default: getListenProgress
   returns null (no prior session); putListenProgress is a resolved
   promise that the per-test cases assert was/wasn't called. The
   explicit return type widens to `record | null` so per-test
   mockResolvedValueOnce({ chapterId, ... }) doesn't trip on the
   default's narrowed-to-null inference. */
interface ListenProgressRecord {
  chapterId: number;
  currentSec: number;
  updatedAt: string;
}
const getListenProgressMock = vi.fn<(bookId: string) => Promise<ListenProgressRecord | null>>(
  async () => null,
);
const putListenProgressMock = vi.fn(
  async (_bookId: string, args: { chapterId: number; currentSec: number }) => ({
    chapterId: args.chapterId,
    currentSec: args.currentSec,
    updatedAt: new Date().toISOString(),
  }),
);

const putListenStatsMock = vi.fn(async (_bookId: string, _body: unknown) => ({}));

vi.mock('../lib/api', () => ({
  api: {
    getChapterAudio: getChapterAudioFn,
    /* Plan 47 — listen-progress hooks. Defaults to "no resume point"
       so the existing test cases see the legacy seek-to-0 behaviour.
       Per-test overrides via getListenProgressMock.mockImplementation
       drive the resume-seek + save-flush specs below. */
    getListenProgress: (bookId: string) => getListenProgressMock(bookId),
    putListenProgress: (bookId: string, args: { chapterId: number; currentSec: number }) =>
      putListenProgressMock(bookId, args),
    /* fs-16 — listen-stats stub. Delegates to a module-level vi.fn() so
       per-test cases can inspect calls. Default: resolves to {}. */
    putListenStats: (bookId: string, body: unknown) => putListenStatsMock(bookId, body),
  },
}));

beforeEach(() => {
  pendingByChapter.clear();
  getChapterAudioMock.mockReset();
  /* Restore the default pendingByChapter implementation for every test;
     jump-to-issue tests override with mockResolvedValue(). */
  getChapterAudioFn.mockReset();
  getChapterAudioFn.mockImplementation(({ chapterId }: { chapterId: number }) => {
    getChapterAudioMock(chapterId);
    return new Promise<ChapterAudio>((resolve) => {
      pendingByChapter.set(chapterId, resolve);
    });
  });
  getListenProgressMock.mockReset();
  /* Default — no resume point. Per-test cases override via
     mockResolvedValueOnce / mockImplementationOnce. */
  getListenProgressMock.mockResolvedValue(null);
  putListenProgressMock.mockReset();
  putListenProgressMock.mockImplementation(async (_bookId, args) => ({
    chapterId: args.chapterId,
    currentSec: args.currentSec,
    updatedAt: new Date().toISOString(),
  }));
  putListenStatsMock.mockReset();
  putListenStatsMock.mockResolvedValue({});
  /* jsdom only stubs HTMLMediaElement minimally — load is a no-op and play
     returns undefined synchronously. Replace play with a resolved-promise
     stub so the component's `void el.play().catch(...)` doesn't trip
     unhandled-rejection noise from any teardown ordering. */
  HTMLMediaElement.prototype.load = vi.fn();
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
});

afterEach(() => {
  pendingByChapter.clear();
});

const chapter1: Chapter = {
  id: 1,
  title: 'Chapter One',
  duration: '11:32',
  state: 'done',
  progress: 1,
  characters: { narrator: 'done' },
};
const chapter2: Chapter = {
  id: 2,
  title: 'Chapter Two',
  duration: '08:14',
  state: 'done',
  progress: 1,
  characters: { narrator: 'done' },
};

const noop = () => {};

async function resolveChapter(
  id: number,
  url: string,
  segments: ChapterAudio['segments'] = [],
) {
  const resolver = pendingByChapter.get(id);
  if (!resolver) throw new Error(`No pending fetch for chapter ${id}`);
  /* The .then handler in MiniPlayer's Effect 1 fires setAudio when this
     resolves; wrap in act so React's commit + Effect 2 run inside the
     test's act window instead of leaking past it. */
  await act(async () => {
    resolver({ url, durationSec: 600, peaks: [], sampleRate: 44100, segments });
  });
}

describe('MiniPlayer — chapter switch', () => {
  it('clears the audio element src when the chapter prop changes, then loads the new URL once metadata arrives', async () => {
    /* Use a single shared store across the rerender so the slice
       state survives the prop swap (matches production where the
       MiniPlayer sits inside one Provider across the whole session). */
    const store = makeStore();
    const { container, rerender } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );

    const audioEl = container.querySelector('audio');
    expect(audioEl).not.toBeNull();

    /* Chapter 1's metadata lands → element points at chapter 1's MP3. */
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await waitFor(() => expect(audioEl!.getAttribute('src')).toMatch(/\/chapters\/1\/audio\.mp3$/));

    /* User clicks Preview on chapter 2 BEFORE the fetch resolves. The
       regression: src used to stay pinned to chapter 1 here, so chapter 1
       kept playing under the chapter 2 UI. */
    rerender(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter2}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={true}
          nextAvailable={false}
        />
      </Provider>,
    );

    await waitFor(() => expect(audioEl!.getAttribute('src')).toBeNull());
    expect(getChapterAudioMock).toHaveBeenLastCalledWith(2);

    /* Chapter 2's metadata lands → element now points at chapter 2's MP3. */
    await resolveChapter(2, '/api/books/book-1/chapters/2/audio.mp3');
    await waitFor(() => expect(audioEl!.getAttribute('src')).toMatch(/\/chapters\/2\/audio\.mp3$/));
  });
});

describe('MiniPlayer — plan 47 resume + flush', () => {
  /* Fire onLoadedMetadata against the <audio> element with a given
     duration. We can't trigger the real DOM event because jsdom never
     fetches the URL — synthesise a load event with a stubbed currentTime
     setter so the component's handler can see the duration value. */
  async function fireLoadedMetadata(audioEl: HTMLAudioElement, durationSec: number) {
    /* duration is read-only on the prototype but a per-element setter
       lets us seed the value the component reads inside onLoadedMetadata. */
    Object.defineProperty(audioEl, 'duration', { configurable: true, value: durationSec });
    await act(async () => {
      audioEl.dispatchEvent(new Event('loadedmetadata'));
    });
  }

  /* Fire onTimeUpdate against the <audio> element. The component reads
     currentTime off the event target — we set the value first, then
     dispatch the event. */
  async function fireTimeUpdate(audioEl: HTMLAudioElement, currentTimeSec: number) {
    Object.defineProperty(audioEl, 'currentTime', {
      configurable: true,
      writable: true,
      value: currentTimeSec,
    });
    await act(async () => {
      audioEl.dispatchEvent(new Event('timeupdate'));
    });
  }

  it('seeks the audio element to the resume point on onLoadedMetadata when listen-progress matches the chapter', async () => {
    getListenProgressMock.mockResolvedValueOnce({
      chapterId: 1,
      currentSec: 42,
      updatedAt: '2026-05-18T01:00:00.000Z',
    });
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    expect(audioEl).not.toBeNull();
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    /* Wait for the listen-progress GET to resolve before metadata fires;
       otherwise the seek-into-pendingSeekRef race-loses. */
    await waitFor(() => expect(getListenProgressMock).toHaveBeenCalled());
    await fireLoadedMetadata(audioEl, 600);
    expect(audioEl.currentTime).toBeCloseTo(42, 5);
  });

  it('does NOT seek when listen-progress is for a different chapter', async () => {
    getListenProgressMock.mockResolvedValueOnce({
      chapterId: 99,
      currentSec: 42,
      updatedAt: '2026-05-18T01:00:00.000Z',
    });
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await waitFor(() => expect(getListenProgressMock).toHaveBeenCalled());
    await fireLoadedMetadata(audioEl, 600);
    expect(audioEl.currentTime).toBe(0);
  });

  it('does NOT seek when the resume point sits within the last second of the chapter', async () => {
    /* Cap at d-1 — a resume parked at 599.5 in a 600 s chapter would
       trip onEnded immediately, which is worse than starting over. */
    getListenProgressMock.mockResolvedValueOnce({
      chapterId: 1,
      currentSec: 599.5,
      updatedAt: '2026-05-18T01:00:00.000Z',
    });
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await waitFor(() => expect(getListenProgressMock).toHaveBeenCalled());
    await fireLoadedMetadata(audioEl, 600);
    expect(audioEl.currentTime).toBe(0);
  });

  it('debounced save fires at the first onTimeUpdate past the 5 s threshold and not before', async () => {
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 600);
    /* Tick at 3 s — below threshold, no save. */
    await fireTimeUpdate(audioEl, 3);
    expect(putListenProgressMock).not.toHaveBeenCalled();
    /* Tick at 7 s — past threshold, save fires. */
    await fireTimeUpdate(audioEl, 7);
    expect(putListenProgressMock).toHaveBeenCalledWith('book-1', { chapterId: 1, currentSec: 7 });
  });

  it('flushes a final save on chapter switch when currentSec is past 5 s', async () => {
    const store = makeStore();
    const { container, rerender } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 600);
    await fireTimeUpdate(audioEl, 17);
    putListenProgressMock.mockClear();
    /* Switch chapters → the chapter-mount effect's cleanup fires for
       chapter 1 with the latest currentSec (17). */
    await act(async () => {
      rerender(
        <Provider store={store}>
          <MiniPlayer
            chapter={chapter2}
            bookId="book-1"
            onClose={noop}
            onPrev={noop}
            onNext={noop}
            prevAvailable={true}
            nextAvailable={false}
          />
        </Provider>,
      );
    });
    expect(putListenProgressMock).toHaveBeenCalledWith('book-1', { chapterId: 1, currentSec: 17 });
  });

  it('does NOT flush on unmount when playback stayed under the 5 s noise floor', async () => {
    const { container, unmount } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 600);
    /* Single tick at 2 s — never crosses the threshold, debounce save
       skips, and the cleanup must NOT fire either. */
    await fireTimeUpdate(audioEl, 2);
    putListenProgressMock.mockClear();
    await act(async () => {
      unmount();
    });
    expect(putListenProgressMock).not.toHaveBeenCalled();
  });
});

describe('MiniPlayer — plan 109 duration source of truth', () => {
  async function resolveChapterWithDuration(id: number, url: string, durationSec: number) {
    const resolver = pendingByChapter.get(id);
    if (!resolver) throw new Error(`No pending fetch for chapter ${id}`);
    await act(async () => {
      resolver({ url, durationSec, peaks: [], sampleRate: 24000, segments: [] });
    });
  }

  async function fireLoadedMetadata(audioEl: HTMLAudioElement, durationSec: number) {
    Object.defineProperty(audioEl, 'duration', { configurable: true, value: durationSec });
    await act(async () => {
      audioEl.dispatchEvent(new Event('loadedmetadata'));
    });
  }

  it('keeps the server durationSec for the scrubber total, not the inflated browser estimate', async () => {
    /* The bug: a legacy Xing-less MP3 makes the browser report a ~7x duration.
       The server's segments.json value (634 s = 10:34) is authoritative and
       must win the displayed total over the browser's 4578 s (76:18). */
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapterWithDuration(1, '/api/books/book-1/chapters/1/audio.mp3', 634);
    await fireLoadedMetadata(audioEl, 4578);

    expect(container.textContent).toContain('10:34'); // formatTime(634)
    expect(container.textContent).not.toContain('76:18'); // formatTime(4578)
  });

  it('falls back to the browser duration when the server provided none', async () => {
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapterWithDuration(1, '/api/books/book-1/chapters/1/audio.mp3', 0);
    await fireLoadedMetadata(audioEl, 600);

    expect(container.textContent).toContain('10:00'); // formatTime(600)
  });
});

describe('MiniPlayer — plan 125 live playhead → Redux', () => {
  async function fireLoadedMetadata(audioEl: HTMLAudioElement, durationSec: number) {
    Object.defineProperty(audioEl, 'duration', { configurable: true, value: durationSec });
    await act(async () => {
      audioEl.dispatchEvent(new Event('loadedmetadata'));
    });
  }
  async function fireTimeUpdate(audioEl: HTMLAudioElement, currentTimeSec: number) {
    Object.defineProperty(audioEl, 'currentTime', {
      configurable: true,
      writable: true,
      value: currentTimeSec,
    });
    await act(async () => {
      audioEl.dispatchEvent(new Event('timeupdate'));
    });
  }

  it('publishes the live playhead on timeupdate with currentSec + resolved durationSec', async () => {
    const store = makeStore();
    const { container } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    /* resolveChapter resolves with durationSec: 600 → totalSec = 600. */
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 600);
    await fireTimeUpdate(audioEl, 42);
    expect(store.getState().listenProgress.livePlayback).toMatchObject({
      bookId: 'book-1',
      chapterId: 1,
      currentSec: 42,
      durationSec: 600,
    });
  });

  it('throttles repeat ticks to ~2 Hz (skips a second tick within 500 ms)', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const store = makeStore();
      const { container } = render(
        <Provider store={store}>
          <MiniPlayer
            chapter={chapter1}
            bookId="book-1"
            onClose={noop}
            onPrev={noop}
            onNext={noop}
            prevAvailable={false}
            nextAvailable={true}
          />
        </Provider>,
      );
      const audioEl = container.querySelector('audio') as HTMLAudioElement;
      await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
      await fireLoadedMetadata(audioEl, 600);
      /* First tick fires (lastLiveDispatchRef starts at 0). */
      await fireTimeUpdate(audioEl, 10);
      expect(store.getState().listenProgress.livePlayback?.currentSec).toBe(10);
      /* Same wall-clock → second tick is throttled, value unchanged. */
      await fireTimeUpdate(audioEl, 11);
      expect(store.getState().listenProgress.livePlayback?.currentSec).toBe(10);
      /* Past the 500 ms window → fires again. */
      now.mockReturnValue(1_000_600);
      await fireTimeUpdate(audioEl, 12);
      expect(store.getState().listenProgress.livePlayback?.currentSec).toBe(12);
    } finally {
      now.mockRestore();
    }
  });

  it('clears the live playhead on unmount / chapter teardown', async () => {
    const store = makeStore();
    const { container, unmount } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 600);
    await fireTimeUpdate(audioEl, 30);
    expect(store.getState().listenProgress.livePlayback).not.toBeNull();
    await act(async () => {
      unmount();
    });
    expect(store.getState().listenProgress.livePlayback).toBeNull();
  });
});

describe('MiniPlayer — fe-24 skip forward/back', () => {
  function makeAudioWithDuration(audioEl: HTMLAudioElement, durationSec: number) {
    Object.defineProperty(audioEl, 'duration', { configurable: true, value: durationSec });
  }
  function seedCurrentTime(audioEl: HTMLAudioElement, sec: number) {
    Object.defineProperty(audioEl, 'currentTime', {
      configurable: true,
      writable: true,
      value: sec,
    });
  }
  async function fireLoadedMetadata(audioEl: HTMLAudioElement) {
    await act(async () => {
      audioEl.dispatchEvent(new Event('loadedmetadata'));
    });
  }

  it('skip-forward advances currentTime by the configured delta (default 30 s)', async () => {
    const store = makeStore();
    const { container, getByTestId } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    makeAudioWithDuration(audioEl, 600);
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl);
    /* Seed AFTER load — the audio.url effect resets currentTime to 0 on
       every src swap, so a pre-load seed would be clobbered. */
    seedCurrentTime(audioEl, 10);
    await act(async () => {
      getByTestId('mini-player-skip-forward').click();
    });
    expect(audioEl.currentTime).toBe(40);
  });

  it('skip-back from t=5 with delta 15 floors at 0', async () => {
    const store = makeStore();
    const { container, getByTestId } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    makeAudioWithDuration(audioEl, 600);
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl);
    seedCurrentTime(audioEl, 5);
    await act(async () => {
      getByTestId('mini-player-skip-back').click();
    });
    expect(audioEl.currentTime).toBe(0);
  });

  it('skip-forward clamps at the chapter duration', async () => {
    const store = makeStore();
    const { container, getByTestId } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    makeAudioWithDuration(audioEl, 600);
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl);
    seedCurrentTime(audioEl, 590);
    await act(async () => {
      getByTestId('mini-player-skip-forward').click();
    });
    expect(audioEl.currentTime).toBe(600);
  });
});

describe('MiniPlayer — fe-23 auto-advance onEnded matrix', () => {
  /* Drive a fully-mounted player to the onEnded event, returning the
     onNext spy + the audio element so each case can assert advance vs.
     stop. The settings slice's autoAdvance flag is flipped via dispatch
     before the event fires. */
  async function mountAndEnd(opts: {
    autoAdvance: boolean;
    nextAvailable: boolean;
    armEndOfChapter?: boolean;
  }) {
    const store = makeStore();
    store.dispatch(settingsSlice.actions.setAutoAdvance(opts.autoAdvance));
    const onNext = vi.fn();
    const { container, getByTestId } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={onNext}
          prevAvailable={false}
          nextAvailable={opts.nextAvailable}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    if (opts.armEndOfChapter) {
      /* Open the sleep menu + pick end-of-chapter so the onEnded path
         sees a fired sleep timer. */
      await act(async () => {
        getByTestId('mini-player-sleep-toggle').click();
      });
      await act(async () => {
        getByTestId('mini-player-sleep-option-end-of-chapter').click();
      });
    }
    await act(async () => {
      audioEl.dispatchEvent(new Event('ended'));
    });
    return { onNext, audioEl };
  }

  it('autoAdvance=true + nextAvailable=true + sleep not fired → calls onNext and stays playing', async () => {
    const { onNext, audioEl } = await mountAndEnd({ autoAdvance: true, nextAvailable: true });
    expect(onNext).toHaveBeenCalledTimes(1);
    /* `playing` stays true: the player effect calls play() (jsdom stub),
       it never paused. The component never called setPlaying(false). */
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    expect(audioEl).not.toBeNull();
  });

  it('nextAvailable=false → does NOT call onNext (last chapter stops)', async () => {
    const { onNext } = await mountAndEnd({ autoAdvance: true, nextAvailable: false });
    expect(onNext).not.toHaveBeenCalled();
  });

  it('autoAdvance=false → does NOT call onNext', async () => {
    const { onNext } = await mountAndEnd({ autoAdvance: false, nextAvailable: true });
    expect(onNext).not.toHaveBeenCalled();
  });

  it('end-of-chapter sleep timer fired → does NOT call onNext (stops)', async () => {
    const { onNext } = await mountAndEnd({
      autoAdvance: true,
      nextAvailable: true,
      armEndOfChapter: true,
    });
    expect(onNext).not.toHaveBeenCalled();
  });
});

describe('MiniPlayer — fs-16 wall-clock listening stats', () => {
  /* Helper: set currentTime on the element then dispatch timeupdate. */
  async function fireTimeUpdate(audioEl: HTMLAudioElement, currentTimeSec: number) {
    Object.defineProperty(audioEl, 'currentTime', {
      configurable: true,
      writable: true,
      value: currentTimeSec,
    });
    await act(async () => {
      audioEl.dispatchEvent(new Event('timeupdate'));
    });
  }

  it('reports wall-clock listening seconds to putListenStats on the 5 s periodic flush', async () => {
    /* Use fake timers so Date.now() is deterministic — the accumulator
       uses () => Date.now() as its clock, and the 5 s debounce gate in
       onTimeUpdate also reads Date.now(). Start at t=10 000 ms so the
       very first flush clears the lastSavedAtRef=0 gate (10000 >= 5000). */
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);

      const { container } = renderPlayer(
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />,
      );
      const audioEl = container.querySelector('audio') as HTMLAudioElement;

      /* Let the chapter audio resolve so onTimeUpdate actually gates on `chapter`. */
      await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');

      /* Wait for the playing=true useEffect to fire onPlay(), then advance
         the clock by 10 s so the accumulator can attribute 10 s to today. */
      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });

      /* Fire a timeupdate with currentTime > 5 to clear the noise guard,
         and Date.now() = 10 000 >= lastSavedAtRef(0) + 5 000, so the 5 s
         gate passes and the flush fires. */
      await fireTimeUpdate(audioEl, 7);

      expect(putListenStatsMock).toHaveBeenCalledTimes(1);
      const [calledBookId, calledBody] = (
        putListenStatsMock.mock.calls[0] as unknown
      ) as [string, { sessionId: string; days: { date: string; seconds: number }[] }];
      expect(calledBookId).toBe('book-1');
      expect(calledBody.sessionId).toBeTruthy();
      expect(calledBody.sessionId.length).toBeGreaterThan(0);
      expect(calledBody.days).toHaveLength(1);
      expect(calledBody.days[0].seconds).toBeGreaterThan(0);
      expect(calledBody.days[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('MiniPlayer — volume slider (fe-25)', () => {
  it('persists the chosen volume to the settings slice and applies it to the audio element', async () => {
    const store = makeStore();
    const { container, getByTestId, queryByTestId } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio')!;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await waitFor(() => expect(audioEl.getAttribute('src')).toMatch(/audio\.mp3$/));

    /* Slider lives inside a popover the volume button toggles open. */
    expect(queryByTestId('mini-player-volume-slider')).toBeNull();
    fireEvent.click(getByTestId('mini-player-volume-toggle'));
    const slider = getByTestId('mini-player-volume-slider') as HTMLInputElement;

    fireEvent.change(slider, { target: { value: '0.3' } });

    expect(store.getState().settings.playerVolume).toBeCloseTo(0.3);
    await waitFor(() => expect(audioEl.volume).toBeCloseTo(0.3));
  });

  it('hydrates the audio element volume from the persisted settings level on load', async () => {
    const store = makeStore();
    store.dispatch(settingsSlice.actions.setPlayerVolume(0.5));
    const { container } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio')!;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    /* The url effect re-applies the saved volume after src/load. */
    await waitFor(() => expect(audioEl.volume).toBeCloseTo(0.5));
  });
});

describe('MiniPlayer — scrubber thumb touch fallback (fe-5)', () => {
  it('thumb carries the coarse-pointer reveal fallback', () => {
    const { getByTestId } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
      />,
    );
    const thumb = getByTestId('scrubber-thumb');
    expect(thumb).toHaveClass('coarse-pointer:opacity-100');
    expect(thumb).toHaveClass('opacity-0'); // hidden by default for mouse
    expect(thumb).toHaveClass('group-hover:opacity-100');
  });
});

describe('MiniPlayer — makeSessionId (insecure-randomness fix)', () => {
  it('mints a non-empty session id without Math.random', () => {
    expect(makeSessionId()).toMatch(/^(ss_|[0-9a-f-]{36})/i);
  });
});

describe('MiniPlayer — onCrossedFinish (Task 4 / fs-15 auto-finish)', () => {
  /* Helpers reused across the finish-tail specs. The chapter has
     duration > 10 s so the tail guard fires. */

  async function fireLoadedMetadata(audioEl: HTMLAudioElement, durationSec: number) {
    Object.defineProperty(audioEl, 'duration', { configurable: true, value: durationSec });
    await act(async () => {
      audioEl.dispatchEvent(new Event('loadedmetadata'));
    });
  }

  async function fireTimeUpdate(audioEl: HTMLAudioElement, currentTimeSec: number) {
    Object.defineProperty(audioEl, 'currentTime', {
      configurable: true,
      writable: true,
      value: currentTimeSec,
    });
    await act(async () => {
      audioEl.dispatchEvent(new Event('timeupdate'));
    });
  }

  it('fires onCrossedFinish exactly once when currentTime enters the last 10 s', async () => {
    const onCrossedFinish = vi.fn();
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={false}
        onCrossedFinish={onCrossedFinish}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 600);

    /* At t=585, remaining=15 — outside the tail, no callback yet. */
    await fireTimeUpdate(audioEl, 585);
    expect(onCrossedFinish).not.toHaveBeenCalled();

    /* At t=591, remaining=9 — inside the tail, fires once. */
    await fireTimeUpdate(audioEl, 591);
    expect(onCrossedFinish).toHaveBeenCalledTimes(1);

    /* Second tick inside the tail — dedup ref prevents double-fire. */
    await fireTimeUpdate(audioEl, 595);
    expect(onCrossedFinish).toHaveBeenCalledTimes(1);
  });

  it('fires onCrossedFinish on the ended event when tail did NOT already trigger it', async () => {
    const onCrossedFinish = vi.fn();
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={false}
        onCrossedFinish={onCrossedFinish}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 600);

    /* No time-update crossing the tail — fire ended directly. */
    await act(async () => {
      audioEl.dispatchEvent(new Event('ended'));
    });
    expect(onCrossedFinish).toHaveBeenCalledTimes(1);
  });

  it('does NOT double-fire onCrossedFinish on ended when the tail already triggered it', async () => {
    const onCrossedFinish = vi.fn();
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={false}
        onCrossedFinish={onCrossedFinish}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 600);

    /* Tail fires first. */
    await fireTimeUpdate(audioEl, 592);
    expect(onCrossedFinish).toHaveBeenCalledTimes(1);

    /* ended fires — ref already set, no second call. */
    await act(async () => {
      audioEl.dispatchEvent(new Event('ended'));
    });
    expect(onCrossedFinish).toHaveBeenCalledTimes(1);
  });

  it('re-arms after a chapter change — fires again on the new chapter tail', async () => {
    const onCrossedFinish = vi.fn();
    const store = makeStore();
    const { container, rerender } = render(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
          onCrossedFinish={onCrossedFinish}
        />
      </Provider>,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 600);

    /* Fire finish on chapter 1. */
    await fireTimeUpdate(audioEl, 592);
    expect(onCrossedFinish).toHaveBeenCalledTimes(1);

    /* Switch to chapter 2 — the ref must reset so the callback can fire again. */
    rerender(
      <Provider store={store}>
        <MiniPlayer
          chapter={chapter2}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={true}
          nextAvailable={false}
          onCrossedFinish={onCrossedFinish}
        />
      </Provider>,
    );
    await resolveChapter(2, '/api/books/book-1/chapters/2/audio.mp3');
    await fireLoadedMetadata(audioEl, 500);
    await fireTimeUpdate(audioEl, 492);
    expect(onCrossedFinish).toHaveBeenCalledTimes(2);
  });

  it('does NOT fire when duration is <= 10 s (short clip guard)', async () => {
    const onCrossedFinish = vi.fn();
    const { container } = renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={false}
        onCrossedFinish={onCrossedFinish}
      />,
    );
    const audioEl = container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3');
    await fireLoadedMetadata(audioEl, 8); // only 8 s

    /* Even at currentTime=6 (remaining=2 <= 10), no fire because duration <= 10. */
    await fireTimeUpdate(audioEl, 6);
    expect(onCrossedFinish).not.toHaveBeenCalled();
  });
});

describe('MiniPlayer — issue waveform scrubber', () => {
  it('renders the issue list + keeps the scrubber thumb when a segment is flagged', async () => {
    renderPlayer(
      <MiniPlayer
        chapter={chapter1}
        bookId="book-1"
        onClose={noop}
        onPrev={noop}
        onNext={noop}
        prevAvailable={false}
        nextAvailable={true}
      />,
    );
    /* Resolve with a suspect segment: start=6, end=10, seekSec = 6-2 = 4 → "0:04" */
    await act(async () => {
      const resolver = pendingByChapter.get(1);
      if (!resolver) throw new Error('No pending fetch for chapter 1');
      resolver({
        url: 'blob:x',
        durationSec: 20,
        sampleRate: 44100,
        peaks: Array(240).fill(0.5),
        segments: [{ start: 6, end: 10, characterId: 'n', sentenceId: 1, suspect: true, reasons: ['Long sentence'] }],
      } as never);
    });
    expect(await screen.findByText(/Issue at 0:04: Long sentence/)).toBeInTheDocument();
    expect(screen.getByTestId('scrubber-thumb')).toBeInTheDocument();
  });
});

describe('MiniPlayer — jump-to-issue + auto-seek', () => {
  const audioWithIssues = {
    url: 'blob:x', durationSec: 30, sampleRate: 44100, peaks: Array(240).fill(0.5),
    segments: [{ start: 10, end: 12, characterId: 'n', sentenceId: 1, suspect: true, reasons: ['Long sentence'] }],
  };

  it('⚠ next seeks to the issue seekSec (10 - 2 = 8)', async () => {
    getChapterAudioFn.mockResolvedValue(audioWithIssues as never);
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const el = document.querySelector('audio') as HTMLAudioElement;
    Object.defineProperty(el, 'duration', { configurable: true, value: 30 });
    await screen.findByLabelText(/Next issue/, undefined, { timeout: 5000 });
    await waitFor(() => expect(el.getAttribute('src')).toBe('blob:x'));
    fireEvent.click(screen.getByLabelText(/Next issue/));
    expect(el.currentTime).toBe(8);
  });

  it('marks both issue buttons for the dark-theme amber override', async () => {
    getChapterAudioFn.mockResolvedValue(audioWithIssues as never);
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const next = await screen.findByLabelText(/Next issue/);
    expect(next).toHaveClass('mini-player-issue-button');
    expect(screen.getByLabelText(/Previous issue/)).toHaveClass('mini-player-issue-button');
  });

  it('lists the flagged issues in a hover title on the ⚠ jump button', async () => {
    getChapterAudioFn.mockResolvedValue(audioWithIssues as never);
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const btn = await screen.findByLabelText(/Next issue/);
    // The ⚠ icon must reveal what the issues actually are on hover, not just
    // read "Next issue".
    expect(btn).toHaveAttribute('title', expect.stringContaining('Long sentence'));
  });

  it('auto-seeks to the first issue in the generate context, overriding resume', async () => {
    getChapterAudioFn.mockResolvedValue(audioWithIssues as never);
    getListenProgressMock.mockResolvedValue({ chapterId: 1, currentSec: 25 } as never);
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' }, { autoSeekToIssues: true });
    const el = document.querySelector('audio') as HTMLAudioElement;
    Object.defineProperty(el, 'duration', { configurable: true, value: 30 });
    /* Wait for the issue scrubber marker to appear — that proves issues state
       has settled in the component (issuesRef is populated) AND the
       listen-progress fetch resolved (pendingSeekRef is set). Then fire
       onLoadedMetadata: the auto-seek block runs BEFORE the resume block and
       wins. */
    await screen.findByLabelText(/Next issue/);
    await waitFor(() => expect(getListenProgressMock).toHaveBeenCalled());
    await waitFor(() => expect(el.getAttribute('src')).toBe('blob:x'));
    await act(async () => { fireEvent.loadedMetadata(el); });
    expect(el.currentTime).toBe(8); // first issue seekSec, NOT the 25s resume
  });

  it('does NOT auto-seek when autoSeekToIssues is false (Listen resumes)', async () => {
    getChapterAudioFn.mockResolvedValue(audioWithIssues as never);
    getListenProgressMock.mockResolvedValue({ chapterId: 1, currentSec: 25 } as never);
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' }, { autoSeekToIssues: false });
    const el = document.querySelector('audio') as HTMLAudioElement;
    Object.defineProperty(el, 'duration', { configurable: true, value: 30 });
    /* Wait for issues + listen-progress to both resolve before firing
       loadedMetadata so pendingSeekRef carries the 25 s resume point. */
    await screen.findByLabelText(/Next issue/);
    await waitFor(() => expect(getListenProgressMock).toHaveBeenCalled());
    await waitFor(() => expect(el.getAttribute('src')).toBe('blob:x'));
    await act(async () => { fireEvent.loadedMetadata(el); });
    expect(el.currentTime).toBe(25); // resume bookmark wins
  });

  it('suppresses waveform sr-only issues when peaks are empty (decorative fallback bars)', async () => {
    /* Regression for issue-waveform: the scrubber should pass issues={undefined}
       to <Waveform> when peaks are empty, so amber never paints on decorative
       fallback bars and their sr-only issue list never renders. */
    getChapterAudioFn.mockResolvedValue({
      url: 'blob:x',
      durationSec: 30,
      sampleRate: 44100,
      peaks: [], // Empty peaks — decorative mode
      segments: [{ start: 10, end: 12, characterId: 'n', sentenceId: 1, suspect: true, reasons: ['Long sentence'] }],
    } as never);
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    /* Wait for the player to fetch and settle, so issues state derives
       from the segment (would normally render an issue). */
    const el = document.querySelector('audio') as HTMLAudioElement;
    Object.defineProperty(el, 'duration', { configurable: true, value: 30 });
    await waitFor(() => expect(getChapterAudioFn).toHaveBeenCalled());
    /* Without the guard, the unguarded Waveform would render the sr-only
       issue list even though bars are decorative. Assert the list is absent. */
    expect(screen.queryByText(/Issue at/)).toBeNull();
  });
});

/* fs-10 (#412) — the chapter-title beat is painted as a labelled band at the
   head of the scrubber. It is non-interactive — not a control: clicks must
   reach the scrubber underneath, not hard-seek to 0. See the spec's §6.1 for
   why. */
describe('MiniPlayer — chapter-title band (fs-10)', () => {
  const TITLE_SEGMENTS: ChapterAudio['segments'] = [
    { start: 1.5, end: 3.5, characterId: 'narrator', kind: 'title' },
    { start: 5, end: 600, characterId: 'narrator', sentenceId: 1 },
  ];

  /* Named to avoid shadowing the file's existing `renderPlayer(ui)` helper at
     `:39`, which takes a different argument entirely. */
  function renderTitleBandPlayer() {
    return render(
      <Provider store={makeStore()}>
        <MiniPlayer
          chapter={chapter1}
          bookId="book-1"
          onClose={noop}
          onPrev={noop}
          onNext={noop}
          prevAvailable={false}
          nextAvailable={true}
        />
      </Provider>,
    );
  }

  it('renders the band with payload-derived geometry and label', async () => {
    renderTitleBandPlayer();
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3', TITLE_SEGMENTS);

    const band = await screen.findByTestId('mini-player-title-segment');
    /* 1.5s of a 600s chapter = 0.25% from the left. */
    expect(band.style.left).toBe('0.25%');
    expect(band).toHaveAttribute('title', 'Chapter title · 0:01–0:03');
  });

  it('renders nothing for a legacy chapter with no title segment', async () => {
    renderTitleBandPlayer();
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3', [
      { start: 0, end: 600, characterId: 'narrator', sentenceId: 1 },
    ]);

    await screen.findByTestId('mini-player-scrubber');
    expect(screen.queryByTestId('mini-player-title-segment')).toBeNull();
  });

  it('is not a control — clicking it scrubs to the click position, not to 0', async () => {
    renderTitleBandPlayer();
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3', TITLE_SEGMENTS);

    const band = await screen.findByTestId('mini-player-title-segment');
    const scrubber = screen.getByTestId('mini-player-scrubber');
    /* jsdom reports a zero-size rect; stub the scrubber's so onScrub's
       percentage maths has real numbers to work with. */
    scrubber.getBoundingClientRect = () =>
      ({ left: 0, width: 400, top: 0, height: 28, right: 400, bottom: 28, x: 0, y: 0 }) as DOMRect;

    /* Click 2px in — genuinely ON the band. A hard-seek-to-0 implementation
       would show 0:00; a pass-through shows 2/400 * 600s = 3s. */
    fireEvent.click(band, { clientX: 2 });
    expect(screen.getByText('0:03')).toBeInTheDocument();
  });

  it('is not a focusable control', async () => {
    renderTitleBandPlayer();
    await resolveChapter(1, '/api/books/book-1/chapters/1/audio.mp3', TITLE_SEGMENTS);

    const band = await screen.findByTestId('mini-player-title-segment');
    /* Assert the CONTRACT (not a control, not in the tab order), not the tag
       name — pinning `=== 'SPAN'` would freeze an incidental choice and make a
       later div/span swap look like a regression. */
    expect(band.tagName).not.toBe('BUTTON');
    expect(band).not.toHaveAttribute('tabindex');
    expect(screen.queryByRole('button', { name: /chapter title/i })).toBeNull();
  });
});

describe('MiniPlayer — close button', () => {
  it('has an accessible name', () => {
    const onClose = vi.fn();
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' }, { onClose });
    fireEvent.click(screen.getByRole('button', { name: 'Close player' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

/* The real layout behaviour (nothing clipped, nothing overlapping, every control
   reachable at 320-1200 px) is pinned by step 3's Playwright spec for #5804:
   jsdom does no layout, so this only asserts the structure the fix adds. */
describe('MiniPlayer - scrubber row layout (#5804)', () => {
  it('puts the scrubber group on its own row below xl and in column 4 at xl', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const group = screen.getByTestId('mini-player-scrubber').parentElement as HTMLElement;
    expect(group).toHaveClass('col-span-full');
    expect(group).toHaveClass('order-last');
    expect(group).toHaveClass('xl:col-span-1');
    expect(group).toHaveClass('xl:order-none');
    const grid = group.closest('.grid') as HTMLElement;
    expect(grid).toHaveClass('grid-cols-[minmax(0,1fr)_auto_auto]');
    expect(grid).toHaveClass('xl:grid-cols-[auto_minmax(0,2fr)_auto_minmax(0,3fr)_auto]');
  });

  it('exposes the elapsed and duration labels', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    expect(screen.getByTestId('mini-player-elapsed')).toHaveTextContent('0:00');
    expect(screen.getByTestId('mini-player-duration')).toHaveTextContent('0:30');
  });
});

/* Pinned by step 3's Playwright spec for #5804 (it measures the Close button and
   the three phone rows on screen); jsdom does no layout, so these assert the
   classes that carry the phone arrangement. */
describe('MiniPlayer - phone arrangement (#5804)', () => {
  it('gives Close a 44 px touch target on coarse pointers and still closes', () => {
    const onClose = vi.fn();
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' }, { onClose });
    const close = screen.getByTestId('mini-player-close');
    expect(close).toHaveAttribute('aria-label', 'Close player');
    expect(close).toHaveClass('min-w-[44px]');
    expect(close).toHaveClass('min-h-[44px]');
    expect(close).toHaveClass('fine-pointer:min-w-0');
    expect(close).toHaveClass('fine-pointer:min-h-0');
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('gives every other bar control a 44 px touch floor that a mouse drops', async () => {
    getChapterAudioFn.mockResolvedValue({
      url: 'blob:x', durationSec: 30, sampleRate: 44100, peaks: Array(240).fill(0.5),
      segments: [{ start: 10, end: 12, characterId: 'n', sentenceId: 1, suspect: true, reasons: ['Long sentence'] }],
    } as never);
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    await screen.findByLabelText(/Next issue/);
    fireEvent.click(screen.getByTestId('mini-player-add-marker'));
    const controls = [
      screen.getByTestId('mini-player-speed-toggle'),
      screen.getByLabelText(/Previous issue/),
      screen.getByTestId('mini-player-add-marker'),
      screen.getByTestId('mini-player-sleep-toggle'),
      screen.getByTestId('mini-player-volume-toggle'),
      screen.getByTestId('mini-player-marker-save'),
      screen.getByTestId('mini-player-marker-cancel'),
    ];
    for (const el of controls) {
      for (const c of ['min-w-[44px]', 'min-h-[44px]', 'fine-pointer:min-w-0', 'fine-pointer:min-h-0']) {
        expect(el, `${el.getAttribute('aria-label') ?? el.getAttribute('data-testid')} ${c}`).toHaveClass(c);
      }
    }
  });

  it('lets the marker form wrap below sm so Save and Cancel stay on screen, and keeps one row from sm up (#5804)', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    fireEvent.click(screen.getByTestId('mini-player-add-marker'));
    const form = screen.getByTestId('mini-player-marker-form');
    expect(form).toHaveClass('flex-wrap');
    expect(form).toHaveClass('sm:flex-nowrap');
    const input = screen.getByTestId('mini-player-marker-input');
    expect(input).toHaveClass('basis-full');
    expect(input).toHaveClass('sm:basis-0');
  });

  it('holds the marker form label and placeholder to the /60 faded-text floor on the dark bar (#5997)', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    fireEvent.click(screen.getByTestId('mini-player-add-marker'));
    expect(screen.getByTestId('mini-player-marker-input')).toHaveClass('placeholder:text-canvas/60');
    expect(screen.getByText(/^Marker · CH/)).toHaveClass('text-canvas/60');
  });

  it('gives every popover item (speed, sleep, Cancel timer, volume slider) a 44 px height floor that a mouse drops', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const pin = (el: HTMLElement) => {
      for (const c of ['min-h-[44px]', 'fine-pointer:min-h-0']) {
        expect(el, `${el.getAttribute('data-testid')} ${c}`).toHaveClass(c);
      }
    };
    fireEvent.click(screen.getByTestId('mini-player-speed-toggle'));
    const speed = within(screen.getByTestId('mini-player-speed-menu')).getAllByRole('menuitemradio');
    expect(speed.length).toBeGreaterThan(0);
    speed.forEach(pin);
    fireEvent.click(screen.getByTestId('mini-player-sleep-toggle'));
    fireEvent.click(screen.getByTestId('mini-player-sleep-option-end-of-chapter'));
    fireEvent.click(screen.getByTestId('mini-player-sleep-toggle'));
    const sleep = within(screen.getByTestId('mini-player-sleep-menu')).getAllByRole('menuitem');
    expect(screen.getByTestId('mini-player-sleep-cancel')).toBeInTheDocument();
    expect(sleep.length).toBeGreaterThan(2);
    sleep.forEach(pin);
    fireEvent.click(screen.getByTestId('mini-player-volume-toggle'));
    pin(screen.getByTestId('mini-player-volume-slider'));
  });

  it('caps every upward-opening popover to the room above the bar and lets it scroll (short landscape phones)', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const pinCap = (testid: string) => {
      const menu = screen.getByTestId(testid);
      expect(menu, `${testid} max-h`).toHaveClass('max-h-[calc(100dvh-var(--mini-player-h,0px)-1rem)]');
      expect(menu, `${testid} overflow`).toHaveClass('overflow-y-auto');
    };
    fireEvent.click(screen.getByTestId('mini-player-speed-toggle'));
    pinCap('mini-player-speed-menu');
    fireEvent.click(screen.getByTestId('mini-player-speed-toggle'));
    fireEvent.click(screen.getByTestId('mini-player-sleep-toggle'));
    pinCap('mini-player-sleep-menu');
    fireEvent.click(screen.getByTestId('mini-player-sleep-toggle'));
    fireEvent.click(screen.getByTestId('mini-player-volume-toggle'));
    pinCap('mini-player-volume-menu');
  });

  it('narrows the xl spacer column on coarse pointers so 44 px controls keep the scrubber labels inside', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const grid = screen.getByTestId('mini-player-close').parentElement!.parentElement as HTMLElement;
    expect(grid).toHaveClass('xl:grid-cols-[auto_minmax(0,2fr)_auto_minmax(0,3fr)_auto]');
    expect(grid).toHaveClass('xl:coarse-pointer:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,3fr)_auto]');
  });

  it('shows a compact icon pill, not the "End of ch" text, while End of chapter is armed (#5804)', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    fireEvent.click(screen.getByTestId('mini-player-sleep-toggle'));
    fireEvent.click(screen.getByTestId('mini-player-sleep-option-end-of-chapter'));
    const pill = screen.getByTestId('mini-player-sleep-pill');
    // The accessible name says what the timer is set to; the visible content is just an icon.
    expect(pill).toHaveAttribute('title', 'Sleep timer: end of chapter');
    expect(pill).toHaveTextContent('Sleep timer: end of chapter');
    expect(pill.querySelector('svg')).not.toBeNull();
    expect(pill.querySelector('.sr-only')).not.toBeNull();
    // No visible uppercase label: that label's ~54 px is what squeezed the duration into the speed pill at 1280 px.
    expect(pill).not.toHaveClass('uppercase');
    expect(pill).not.toHaveClass('tracking-widest');
  });

  it('lifts the right-hand group into the phone grid with contents below sm', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const right = screen.getByTestId('mini-player-close').parentElement as HTMLElement;
    expect(right).toHaveClass('contents');
    expect(right).toHaveClass('sm:flex');
  });

  it('shrinks the speed wrapper to its pill below sm so the right-0 menu opens under it', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const wrapper = screen.getByTestId('mini-player-speed-toggle').parentElement as HTMLElement;
    expect(wrapper).toHaveClass('max-sm:order-5');
    expect(wrapper).toHaveClass('max-sm:justify-self-start');
  });

  it('keeps an 8 px row gap below xl, a 20 px column gap from sm, and no row gap at xl', () => {
    renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const grid = screen.getByTestId('mini-player-close').parentElement!.parentElement as HTMLElement;
    expect(grid).toHaveClass('gap-2');
    expect(grid).toHaveClass('sm:gap-x-5');
    expect(grid).toHaveClass('xl:gap-y-0');
    // `sm:gap-5` would also set the row gap and override the 8 px row gap at 640-1279 px.
    expect(grid).not.toHaveClass('sm:gap-5');
  });
});

/* #5804 — the app lays out around the bar's real height (root padding, toast
   stack, manuscript bulk bar all read --mini-player-h), so the player publishes
   it. jsdom has no ResizeObserver; stub one and drive it by hand. */
describe('MiniPlayer - publishes its height (#5804)', () => {
  type RoCb = (entries: Array<{ target: Element; contentRect: { height: number } }>) => void;
  let cb: RoCb | null = null;
  const realRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  beforeEach(() => {
    cb = null;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      constructor(c: RoCb) {
        cb = c;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    };
  });
  afterEach(() => {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = realRO;
    document.documentElement.style.removeProperty('--mini-player-h');
  });

  it('writes --mini-player-h from the observed height and clears it on unmount', () => {
    const { unmount } = renderMiniPlayer({ id: 1, title: 'Ch', duration: '0:30' });
    const root = document.documentElement;
    const bar = screen.getByTestId('mini-player-close').closest('.fixed') as HTMLElement;
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({ height: 117 } as DOMRect);
    act(() => cb!([{ target: bar, contentRect: { height: 117 } }]));
    expect(root.style.getPropertyValue('--mini-player-h')).toBe('117px');
    unmount();
    expect(root.style.getPropertyValue('--mini-player-h')).toBe('');
  });
});

/* #6918 — after a media error the element stays errored until load(), so
   play() alone does nothing once the other program has let go of the file. */
describe('MiniPlayer — Play after a media error (#6918)', () => {
  const set = (el: HTMLAudioElement, name: string, value: unknown) =>
    Object.defineProperty(el, name, { configurable: true, writable: true, value });
  const fire = (el: HTMLAudioElement, name: string) =>
    act(async () => {
      el.dispatchEvent(new Event(name));
    });

  /* As the browser does: load() clears the error and rewinds the element. */
  beforeEach(() => {
    HTMLMediaElement.prototype.load = vi.fn(function (this: HTMLAudioElement) {
      set(this, 'error', null);
      set(this, 'currentTime', 0);
    });
  });

  const player = (chapter: Chapter, extra: Record<string, unknown> = {}) => (
    <MiniPlayer
      chapter={chapter}
      bookId="book-1"
      onClose={noop}
      onPrev={noop}
      onNext={noop}
      prevAvailable={true}
      nextAvailable={true}
      {...extra}
    />
  );

  async function playTo(sec: number, extra: Record<string, unknown> = {}) {
    const store = makeStore();
    const view = render(<Provider store={store}>{player(chapter1, extra)}</Provider>);
    const el = view.container.querySelector('audio') as HTMLAudioElement;
    await resolveChapter(1, '/a.mp3', [
      { start: 10, end: 12, characterId: 'n', sentenceId: 1, suspect: true, reasons: ['x'] },
    ] as never);
    set(el, 'duration', 600);
    await fire(el, 'loadedmetadata');
    set(el, 'currentTime', sec);
    await fire(el, 'timeupdate');
    const next = (chapter: Chapter) =>
      view.rerender(<Provider store={store}>{player(chapter, extra)}</Provider>);
    return { el, next };
  }

  async function breakAudio(el: HTMLAudioElement) {
    set(el, 'error', { code: 2 });
    await fire(el, 'error');
  }

  async function pressPlay() {
    vi.mocked(HTMLMediaElement.prototype.load).mockClear();
    vi.mocked(HTMLMediaElement.prototype.play).mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    });
  }

  it('shows Play again, and pressing it reloads, plays and resumes at the old position', async () => {
    const { el } = await playTo(42);
    await breakAudio(el);
    expect(screen.getByText('Audio failed to load.')).toBeInTheDocument();

    await pressPlay();
    const load = vi.mocked(HTMLMediaElement.prototype.load);
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    expect(load).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalled();
    expect(load.mock.invocationCallOrder[0]).toBeLessThan(play.mock.invocationCallOrder[0]);
    expect(screen.queryByText('Audio failed to load.')).not.toBeInTheDocument();

    await fire(el, 'loadedmetadata');
    expect(el.currentTime).toBe(42);
  });

  it('keeps the position when the first retry fails too', async () => {
    const { el } = await playTo(42);
    await breakAudio(el);
    await pressPlay();
    await fire(el, 'timeupdate'); // the rewound element reports 0
    await breakAudio(el);
    await pressPlay();
    await fire(el, 'loadedmetadata');
    expect(el.currentTime).toBe(42);
  });

  it('keeps the position, not the first issue, in the generate view', async () => {
    const { el } = await playTo(42, { autoSeekToIssues: true });
    await breakAudio(el);
    await pressPlay();
    await fire(el, 'loadedmetadata');
    expect(el.currentTime).toBe(42);
  });

  it('still starts the next chapter by itself', async () => {
    const { el, next } = await playTo(42);
    await breakAudio(el);
    vi.mocked(HTMLMediaElement.prototype.play).mockClear();
    await act(async () => next(chapter2));
    await resolveChapter(2, '/b.mp3');
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    set(el, 'duration', 600);
    await fire(el, 'loadedmetadata');
    expect(el.currentTime).toBe(0);
  });
});
