/* Unit tests for queue-dispatcher-middleware (queue-sole concurrency).
 *
 * The dispatcher is the sole stream-opener: it fills up to N workers from the
 * flat queue across books, opening ONE stream PER CHAPTER (one queue worker =
 * one chapter), and DELETEs an entry once its CHAPTER's stream closes. These
 * tests pin: the open args + row flip, the chapter-level completion DELETE,
 * N-slot fill across books, two same-book chapters opening two streams (no
 * coalescing, no second-request abort since each chapter is keyed
 * independently server-side), no double-claim, and the no-loop invariant. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { configureStore, type Middleware } from '@reduxjs/toolkit';
import { queueSlice, type QueueEntry } from './queue-slice';
import { chaptersSlice, previewChapterComplete } from './chapters-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { holdChapterRows } from './loaded-book-slice.test-helpers';
import { revisionsSlice } from './revisions-slice';
import { uiSlice } from './ui-slice';
import { accountSlice } from './account-slice';
import { notificationsSlice } from './notifications-slice';
import { librarySlice, libraryActions } from './library-slice';
import { queueDispatcherMiddleware } from './queue-dispatcher-middleware';
import { createStreamRunner, type StreamRunner } from './generation-stream-runner';
import { setLanguageGuardHandler } from '../lib/language-guard-bus';
import type { GenerationTick, LibraryBook } from '../lib/types';

const streamGenerationMock = vi.fn();
const cancelStreamMock = vi.fn();
vi.mock('../lib/api', () => ({
  api: {
    streamGeneration: (args: unknown) => {
      streamGenerationMock(args);
      return cancelStreamMock;
    },
    pauseGeneration: () => Promise.resolve(),
  },
}));

const entry = (overrides: Partial<QueueEntry> = {}): QueueEntry => ({
  id: 'e1',
  bookId: 'book-A',
  chapterId: 3,
  scope: 'this',
  addedAt: '2026-05-23T00:00:00.000Z',
  status: 'queued',
  order: 0,
  ...overrides,
});

let fetchMock: ReturnType<typeof vi.fn>;
/* Stateful server-queue mirror so a DELETE removes one entry (not the whole
   queue) and the returned snapshot stays consistent across drains. */
let queueEntries: QueueEntry[] = [];
/* Mirror the queue-global pause flag too, so a POST /api/queue/pause sticks
   across subsequent snapshots (the breaker test asserts the queue STAYS
   paused after it trips). */
let queuePaused = false;

beforeEach(() => {
  queueEntries = [];
  queuePaused = false;
  fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const u = String(url);
    if (u.endsWith('/api/queue/pause')) {
      queuePaused = init?.body ? Boolean(JSON.parse(init.body).paused) : queuePaused;
    } else if (u.includes('/api/queue/enqueue')) {
      const incoming = init?.body ? (JSON.parse(init.body).entries as QueueEntry[]) : [];
      queueEntries = [...queueEntries, ...incoming];
    } else if (init?.method === 'POST' && u.endsWith('/start')) {
      /* Status-only mark to in_progress (no reorder). */
      const id = u.split('/').slice(-2)[0];
      queueEntries = queueEntries.map((e) => (e.id === id ? { ...e, status: 'in_progress' } : e));
    } else if (init?.method === 'POST' && u.endsWith('/complete')) {
      /* Resolve a finished entry. Body `{ outcome }`: `done` (default) prunes;
         `failed` keeps it as failed (lingers for retry). */
      const id = u.split('/').slice(-2)[0];
      const body = init?.body ? (JSON.parse(init.body) as { outcome?: string; errorReason?: string }) : {};
      if (body.outcome === 'failed') {
        queueEntries = queueEntries.map((e) =>
          e.id === id ? { ...e, status: 'failed', errorReason: body.errorReason ?? null } : e,
        );
      } else {
        queueEntries = queueEntries.filter((e) => e.id !== id);
      }
    } else if (init?.method === 'DELETE') {
      const id = u.split('/').pop();
      queueEntries = queueEntries.filter((e) => e.id !== id);
    }
    return jsonResp({ entries: queueEntries, paused: queuePaused });
  });
  vi.stubGlobal('fetch', fetchMock);
  streamGenerationMock.mockClear();
  cancelStreamMock.mockClear();
});

/* Seed the queue in BOTH the store and the mock mirror so DELETE responses
   stay consistent. */
function seed(store: ReturnType<typeof makeStore>, entries: QueueEntry[]): void {
  queueEntries = [...entries];
  store.dispatch(queueSlice.actions.setSnapshot({ entries: queueEntries, paused: false }));
}

afterEach(() => {
  /* The dispatcher suite drives a real createStreamRunner; a language-guard
     test registers a handler on the shared bus so emitLanguageGuard accepts.
     Always clear it so it can't leak into the next test. */
  setLanguageGuardHandler(null);
  vi.unstubAllGlobals();
});

function jsonResp(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: () => Promise.resolve(body),
  } as Response;
}

function makeStore(generationWorkers = 1, extraMiddleware: Middleware[] = []) {
  let runner: StreamRunner | null = null;
  const getRunner = (): StreamRunner => runner!;
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      queue: queueSlice.reducer,
      chapters: chaptersSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      revisions: revisionsSlice.reducer,
      account: accountSlice.reducer,
      notifications: notificationsSlice.reducer,
      library: librarySlice.reducer,
    },
    preloadedState: {
      account: { ...accountSlice.getInitialState(), generationWorkers },
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false }).concat(queueDispatcherMiddleware(getRunner), ...extraMiddleware),
  });
  runner = createStreamRunner(store);
  return store;
}

async function flushMicro(): Promise<void> {
  /* The dispatcher fires its tick from a queueMicrotask, and the /start +
     /complete thunks chain fetch → res.json() → setSnapshot (each an await),
     which can re-trigger a tick. Flush generously so every cascade settles
     before assertions read the slice. */
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

/* Shared lookup: find the open call for a (book, chapter) and return its
   onTick, so completeStream/failStream/parkStream drive the SAME mocked
   stream instead of each re-deriving the match. */
function findOnTick(bookId: string, chapterId: number): (ev: GenerationTick) => void {
  const call = streamGenerationMock.mock.calls.find((c) => {
    const a = c[0] as { bookId?: string; chapterIds?: number[] };
    return a.bookId === bookId && (a.chapterIds ?? []).includes(chapterId);
  });
  if (!call) throw new Error(`no open stream for ${bookId}::${chapterId}`);
  return (call[0] as { onTick: (ev: GenerationTick) => void }).onTick;
}

/* Drive a stream to completion by feeding an idle tick through the runner's
   per-stream onTick (the runner then closes that chapter's handle + clears
   its snapshot, which wakes the dispatcher). */
function completeStream(bookId: string, chapterId: number): void {
  findOnTick(bookId, chapterId)({ type: 'idle' } as GenerationTick);
}

/* Drive a stream to FAILURE: a chapter_failed tick (records the reason in the
   runner) followed by idle (closes the stream → wakes the dispatcher, which
   then reconciles the entry as `failed`). */
function failStream(
  bookId: string,
  chapterId: number,
  reason: string,
  errorCode?: string,
): void {
  const onTick = findOnTick(bookId, chapterId);
  onTick({ type: 'chapter_failed', chapterId, errorReason: reason, errorCode } as GenerationTick);
  onTick({ type: 'idle' } as GenerationTick);
}

/* Drive a stream to a loud-fallback-gate PARK: a `chapter_awaiting_fallback_confirm`
   tick, with no queue-snapshot update dispatched in between (nothing in
   generation-stream-runner.ts's handling of that tick touches the queue
   slice). #1284's regression test relies on this NOT seeding the store with
   `status: 'awaiting_confirm'` first, unlike the older "does NOT /complete"
   test above — that's the real race.
   No trailing `idle` tick here (#3029): the runner now closes the stream
   handle synchronously off the park tick itself (see generation-stream-
   runner.ts), so a subsequent `idle` — which the real server still sends on
   the same response — early-returns on the already-missing handle and would
   assert nothing. */
function parkStream(
  bookId: string,
  chapterId: number,
  fallbackCharacters: Array<{ id: string; name?: string }> = [],
): void {
  const onTick = findOnTick(bookId, chapterId);
  onTick({ type: 'chapter_awaiting_fallback_confirm', chapterId, fallbackCharacters } as GenerationTick);
}

const openedBookIds = () =>
  streamGenerationMock.mock.calls.map((c) => (c[0] as { bookId: string }).bookId);

/* The single chapterId each open call carries (one chapter per stream). */
const openedChapterIds = () =>
  streamGenerationMock.mock.calls.map((c) => (c[0] as { chapterIds: number[] }).chapterIds);

describe('queue-dispatcher-middleware (queue-sole concurrency)', () => {
  it('opens a stream for a same-book entry and flips its rows', async () => {
    const store = makeStore();
    holdChapterRows(store, 'book-A');
    store.dispatch(
      chaptersSlice.actions.setChapters([
        { id: 3, title: 'Chapter 3', state: 'done', progress: 1, duration: '0:30', characters: {} },
      ] as never),
    );
    seed(store, [entry()]);
    await flushMicro();

    expect(streamGenerationMock).toHaveBeenCalledTimes(1);
    const args = streamGenerationMock.mock.calls[0][0] as {
      bookId: string;
      chapterIds: number[];
    };
    expect(args.bookId).toBe('book-A');
    /* One chapter on the wire (chapterIds is the server contract; the runner
       keys its handle off the same single chapter via the opts.chapterId,
       which is not part of the streamGeneration wire args). */
    expect(args.chapterIds).toEqual([3]);
    /* Viewed-book row flipped to in_progress via regenerateChapterIds. */
    expect(store.getState().chapters.chapters[0].state).toBe('in_progress');
  });

  it('flips the claimed entry to in_progress on claim, so the modal reads "In flight"', async () => {
    const store = makeStore(2);
    const status = () => store.getState().queue.entries.find((x) => x.id === 'a3')?.status;
    const a3 = entry({ id: 'a3', bookId: 'book-A', chapterId: 3 });
    seed(store, [a3]);
    await flushMicro();
    /* The slice shows in_progress (not "queued"), which is what the modal's
       per-row "In flight" label keys off. */
    expect(status()).toBe('in_progress');
    /* #6598 — the server marks the entry when it accepts the render; an answer
       from before that still says `queued` and must not change the label. */
    store.dispatch(queueSlice.actions.setSnapshot({ entries: [a3], paused: false }));
    await flushMicro();
    expect(status()).toBe('in_progress');
    expect(streamGenerationMock).toHaveBeenCalledTimes(1);
  });

  it('#6598 — POSTs /start on the first tick of the stream, not at the claim, and only once', async () => {
    const starts = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/start'));
    const store = makeStore(2);
    seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
    await flushMicro();
    expect(starts()).toEqual([]);
    const progress = { type: 'progress', chapterId: 3, characterId: 'narrator', progress: 0.1 } as GenerationTick;
    findOnTick('book-A', 3)(progress);
    findOnTick('book-A', 3)(progress);
    await flushMicro();
    expect(starts()).toEqual([['/api/queue/a3/start', { method: 'POST' }]]);
  });

  it('#6598 — a claim ends when the server no longer has the entry as queued', async () => {
    const store = makeStore(1);
    seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
    await flushMicro();
    expect(store.getState().queue.claimed).toEqual(['a3']);
    findOnTick('book-A', 3)({ type: 'idle' } as GenerationTick);
    await flushMicro();
    expect(store.getState().queue.entries).toEqual([]);
    expect(store.getState().queue.claimed).toEqual([]);
  });

  it('#6598 — a failed render still `queued` on the server is not started again while its /complete is on its way', async () => {
    const store = makeStore(1);
    const a3 = entry({ id: 'a3', bookId: 'book-A', chapterId: 3 });
    seed(store, [a3]);
    await flushMicro();
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    findOnTick('book-A', 3)({ type: 'chapter_failed', chapterId: 3, errorReason: 'x' } as GenerationTick);
    findOnTick('book-A', 3)({ type: 'idle' } as GenerationTick);
    await flushMicro();
    /* A /start here could be answered last, with an entry that is no longer so. */
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/queue/a3/complete']);
    store.dispatch(queueSlice.actions.setSnapshot({ entries: [a3], paused: false }));
    await flushMicro();
    expect(streamGenerationMock).toHaveBeenCalledTimes(1);

    /* The claim ends with it: a Retry is a new claim. */
    answer(jsonResp({ entries: [{ ...a3, status: 'failed' }], paused: false }));
    await flushMicro();
    store.dispatch(queueSlice.actions.setSnapshot({ entries: [a3], paused: false }));
    await flushMicro();
    expect(streamGenerationMock).toHaveBeenCalledTimes(2);
  });

  it('marks ALL N claimed entries in_progress when several run concurrently', async () => {
    const store = makeStore(2);
    seed(store, [
      entry({ id: 'a3', bookId: 'book-A', chapterId: 3 }),
      entry({ id: 'b1', bookId: 'book-B', chapterId: 1 }),
    ]);
    await flushMicro();
    /* Two workers → two concurrent chapters → both entries in_progress. */
    const statuses = store.getState().queue.entries.map((e) => [e.id, e.status]);
    expect(statuses).toEqual(
      expect.arrayContaining([
        ['a3', 'in_progress'],
        ['b1', 'in_progress'],
      ]),
    );
  });

  it('opens ONE stream PER same-book chapter (no coalescing, no second-request abort)', async () => {
    const store = makeStore(2);
    seed(store, [
      entry({ id: 'a3', bookId: 'book-A', chapterId: 3 }),
      entry({ id: 'a4', bookId: 'book-A', chapterId: 4 }),
    ]);
    await flushMicro();
    /* Each same-book chapter rides its OWN forced request, keyed
       `${bookId}::${chapterId}` server-side — two streams, never one that
       aborts the other. */
    expect(streamGenerationMock).toHaveBeenCalledTimes(2);
    expect(openedBookIds()).toEqual(['book-A', 'book-A']);
    /* Each stream carries exactly one chapter on the wire. */
    expect(
      openedChapterIds()
        .map((ids) => ids[0])
        .sort(),
    ).toEqual([3, 4]);
  });

  it('chapter-level completion: completing ch3’s stream removes its entry without waiting on ch4', async () => {
    const store = makeStore(2);
    seed(store, [
      entry({ id: 'a3', bookId: 'book-A', chapterId: 3 }),
      entry({ id: 'a4', bookId: 'book-A', chapterId: 4 }),
    ]);
    await flushMicro();
    expect(streamGenerationMock).toHaveBeenCalledTimes(2);

    /* Close ONLY chapter 3's stream. */
    completeStream('book-A', 3);
    await flushMicro();
    /* ch3's entry completed (done-prune via /complete, NOT DELETE — the entry
       is in_progress by now); ch4 still in flight (not completed yet). */
    const doneInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome: 'done' }),
    };
    expect(fetchMock).toHaveBeenCalledWith('/api/queue/a3/complete', doneInit);
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/api/queue/a4/complete'))).toBe(
      false,
    );

    /* Now close chapter 4. */
    completeStream('book-A', 4);
    await flushMicro();
    expect(fetchMock).toHaveBeenCalledWith('/api/queue/a4/complete', doneInit);
  });

  it('#3919 clears a preview whose chapter finished without a review render, and says so', async () => {
    const store = makeStore(2);
    store.dispatch(
      uiSlice.actions.setPreviewRegen({
        bookId: 'book-A',
        characterId: 'c1',
        previewChapterId: 3,
        remainingChapterIds: [4],
        reason: 'voice',
        note: '',
      }),
    );
    seed(store, [
      entry({ id: 'a3', bookId: 'book-A', chapterId: 3, review: { characterId: 'c1', triggeredBy: 'x' } }),
    ]);
    await flushMicro();
    completeStream('book-A', 3);
    await flushMicro();
    expect(store.getState().ui.previewRegen).toBeNull();
    expect(store.getState().notifications.toasts).toEqual([
      expect.objectContaining({ kind: 'warn', dedupeKey: 'preview-never-rendered:book-A' }),
    ]);
    /* A halt closes the stream the same way; the copy must not claim a finish. */
    expect(store.getState().notifications.toasts[0].message).not.toMatch(/finished/);
  });

  it('#5034 a preview chapter ending take_details_pending counts as complete: preview kept, no cancel toast', async () => {
    /* The stream middleware is not in this store, so stand in for its OD28 step (arming `completed`
       on a previewChapterComplete for the preview's own chapter) and record what the runner sent. */
    const completions: { bookId: string; chapterId: number; reviewOutcome?: string }[] = [];
    const armPreview: Middleware = (api) => (next) => (action) => {
      if (previewChapterComplete.match(action)) {
        completions.push(action.payload);
        const pv = api.getState().ui.previewRegen;
        if (pv) {
          api.dispatch(
            uiSlice.actions.setPreviewRegen({
              ...pv,
              completed: { reviewOutcome: action.payload.reviewOutcome, stubFallback: true },
            }),
          );
        }
      }
      return next(action);
    };
    const store = makeStore(2, [armPreview]);
    store.dispatch(
      uiSlice.actions.setPreviewRegen({
        bookId: 'book-A',
        characterId: 'c1',
        previewChapterId: 3,
        remainingChapterIds: [4],
        reason: 'voice',
        note: '',
      }),
    );
    seed(store, [
      entry({ id: 'a3', bookId: 'book-A', chapterId: 3, review: { characterId: 'c1', triggeredBy: 'x' } }),
    ]);
    await flushMicro();
    const onTick = findOnTick('book-A', 3);
    onTick({
      type: 'chapter_failed',
      chapterId: 3,
      code: 'take_details_pending',
      errorReason: 'The new take was saved, but its details could not be recorded yet.',
    } as unknown as GenerationTick);
    onTick({ type: 'idle' } as GenerationTick);
    await flushMicro();

    expect(completions).toEqual([{ bookId: 'book-A', chapterId: 3, reviewOutcome: undefined, detailsPending: true }]);
    const pv = store.getState().ui.previewRegen;
    expect(pv).not.toBeNull();
    expect(pv?.remainingChapterIds).toEqual([4]);
    expect(pv?.completed).toBeDefined();
    /* Only the runner's neutral notice; the "stopped before producing a new take" warn is gone. */
    expect(store.getState().notifications.toasts).toEqual([
      expect.objectContaining({ kind: 'info', dedupeKey: 'take-details-pending:book-A:3' }),
    ]);
  });

  it('#5034 an ordinary (non-review) take_details_pending render does not complete the preview', async () => {
    const completions: unknown[] = [];
    const record: Middleware = () => (next) => (action) => {
      if (previewChapterComplete.match(action)) completions.push(action.payload);
      return next(action);
    };
    const store = makeStore(1, [record]);
    seed(store, [entry({ id: 'plain', bookId: 'book-A', chapterId: 3 })]);
    await flushMicro();
    const onTick = findOnTick('book-A', 3);
    onTick({ type: 'chapter_failed', chapterId: 3, code: 'take_details_pending' } as unknown as GenerationTick);
    onTick({ type: 'idle' } as GenerationTick);
    await flushMicro();
    expect(completions).toEqual([]);
  });

  it('#3919 an ordinary entry for the preview’s chapter finishing does not cancel the preview', async () => {
    const store = makeStore(1);
    store.dispatch(
      uiSlice.actions.setPreviewRegen({
        bookId: 'book-A',
        characterId: 'c1',
        previewChapterId: 3,
        remainingChapterIds: [4],
        reason: 'voice',
        note: '',
      }),
    );
    seed(store, [
      entry({ id: 'ordinary', bookId: 'book-A', chapterId: 3, order: 0 }),
      entry({
        id: 'preview',
        bookId: 'book-A',
        chapterId: 3,
        order: 1,
        review: { characterId: 'c1', triggeredBy: 'x' },
      }),
    ]);
    await flushMicro();
    completeStream('book-A', 3);
    await flushMicro();
    expect(store.getState().ui.previewRegen).not.toBeNull();
    expect(store.getState().notifications.toasts).toEqual([]);
    /* The preview's own entry opens next (a second stream for chapter 3). The
       review completion that arms it is the stream middleware's job (not in
       this store), so arm it by hand: the entry's close then leaves it alone. */
    expect(streamGenerationMock).toHaveBeenCalledTimes(2);
    const cur = store.getState().ui.previewRegen!;
    store.dispatch(
      uiSlice.actions.setPreviewRegen({ ...cur, completed: { reviewOutcome: 'recorded', stubFallback: false } }),
    );
    (streamGenerationMock.mock.calls[1][0] as { onTick: (ev: GenerationTick) => void }).onTick({
      type: 'idle',
    } as GenerationTick);
    await flushMicro();
    expect(store.getState().ui.previewRegen?.completed).toMatchObject({ reviewOutcome: 'recorded' });
  });

  it('#3919 a review entry finishing for another chapter or book leaves the preview alone', async () => {
    const store = makeStore(2);
    store.dispatch(
      uiSlice.actions.setPreviewRegen({
        bookId: 'book-A',
        characterId: 'c1',
        previewChapterId: 3,
        remainingChapterIds: [4],
        reason: 'voice',
        note: '',
      }),
    );
    const review = { characterId: 'c2', triggeredBy: 'x' };
    seed(store, [
      entry({ id: 'otherCh', bookId: 'book-A', chapterId: 9, order: 0, review }),
      entry({ id: 'otherBook', bookId: 'book-B', chapterId: 3, order: 1, review }),
    ]);
    await flushMicro();
    completeStream('book-A', 9);
    completeStream('book-B', 3);
    await flushMicro();
    expect(store.getState().ui.previewRegen).not.toBeNull();
    expect(store.getState().notifications.toasts).toEqual([]);
  });

  it('#3919 leaves a preview alone once its chapter reported a review completion', async () => {
    const store = makeStore(2);
    store.dispatch(
      uiSlice.actions.setPreviewRegen({
        bookId: 'book-A',
        characterId: 'c1',
        previewChapterId: 3,
        remainingChapterIds: [4],
        reason: 'voice',
        note: '',
        completed: { stubFallback: false },
      }),
    );
    seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
    await flushMicro();
    completeStream('book-A', 3);
    await flushMicro();
    expect(store.getState().ui.previewRegen).not.toBeNull();
  });

  it('fills up to N workers across books and holds the rest', async () => {
    const store = makeStore(2);
    seed(store, [
      entry({ id: 'a', bookId: 'book-A', chapterId: 1 }),
      entry({ id: 'b', bookId: 'book-B', chapterId: 1 }),
      entry({ id: 'c', bookId: 'book-C', chapterId: 1 }),
    ]);
    await flushMicro();
    /* N=2 → two chapters streaming, the third waits. */
    expect(openedBookIds().sort()).toEqual(['book-A', 'book-B']);

    /* Book-A's chapter finishes → its slot frees → book-C opens. */
    completeStream('book-A', 1);
    await flushMicro();
    expect(openedBookIds()).toContain('book-C');
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/api/queue/a/complete'))).toBe(
      true,
    );
  });

  it('completes an entry only after its chapter’s stream closes (no-loop)', async () => {
    const store = makeStore(2);
    holdChapterRows(store, 'book-A');
    store.dispatch(
      chaptersSlice.actions.setChapters([
        {
          id: 3,
          title: 'Chapter 3',
          state: 'queued',
          progress: 0,
          duration: '0:30',
          characters: {},
        },
      ] as never),
    );
    seed(store, [entry()]);
    await flushMicro();
    expect(streamGenerationMock).toHaveBeenCalledTimes(1);
    /* No completion-removal while the stream is live (the claim POSTed /start,
       but never /complete and never DELETE). */
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/complete'))).toBe(false);
    expect(
      fetchMock.mock.calls.some((c) => (c[1] as { method?: string })?.method === 'DELETE'),
    ).toBe(false);

    /* Mark the chapter done + close the stream (idle). */
    store.dispatch(
      chaptersSlice.actions.applyGenerationTick({
        type: 'chapter_complete',
        chapterId: 3,
      } as GenerationTick),
    );
    completeStream('book-A', 3);
    await flushMicro();

    /* Entry completed exactly once (outcome:done — no failure recorded), and no
       re-open of the done chapter. */
    expect(fetchMock).toHaveBeenCalledWith('/api/queue/e1/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome: 'done' }),
    });
    expect(streamGenerationMock).toHaveBeenCalledTimes(1);
  });

  it('marks a FAILED chapter as failed (lingers) not done-pruned, and a retry re-runs it', async () => {
    const store = makeStore(1);
    seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
    await flushMicro();
    expect(streamGenerationMock).toHaveBeenCalledTimes(1);

    /* Chapter fails: chapter_failed records the reason, then idle closes the
       stream → the dispatcher reconciles. */
    failStream('book-A', 3, 'sidecar 500');
    await flushMicro();

    /* /complete sent outcome:failed → the entry LINGERS as failed (not removed). */
    const completeCall = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/a3/complete'));
    expect(completeCall).toBeDefined();
    expect(JSON.parse((completeCall![1] as { body: string }).body).outcome).toBe('failed');
    const failed = store.getState().queue.entries.find((e) => e.id === 'a3');
    expect(failed?.status).toBe('failed');
    expect(failed?.errorReason).toBe('sidecar 500');

    /* Retry — the user flips it back to queued. The dispatcher must re-claim it
       (a failed entry was NOT added to the no-reclaim `completed` set), opening
       a SECOND stream for chapter 3. */
    queueEntries = queueEntries.map((e) =>
      e.id === 'a3' ? { ...e, status: 'queued', errorReason: null } : e,
    );
    store.dispatch(queueSlice.actions.setSnapshot({ entries: queueEntries, paused: false }));
    await flushMicro();
    const opensForCh3 = streamGenerationMock.mock.calls.filter((c) =>
      ((c[0] as { chapterIds?: number[] }).chapterIds ?? []).includes(3),
    );
    expect(opensForCh3).toHaveLength(2);
  });

  it('does not double-claim across back-to-back snapshots', async () => {
    const store = makeStore(2);
    seed(store, [entry({ id: 'a', bookId: 'book-A', chapterId: 1 })]);
    /* A second identical snapshot tick must not re-claim the same entry. */
    store.dispatch(
      queueSlice.actions.setSnapshot({
        entries: [entry({ id: 'a', bookId: 'book-A', chapterId: 1 })],
        paused: false,
      }),
    );
    await flushMicro();
    /* The single entry opens exactly one stream despite two snapshot ticks. */
    expect(streamGenerationMock).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch while the queue is paused', async () => {
    const store = makeStore(2);
    store.dispatch(queueSlice.actions.setSnapshot({ entries: [entry()], paused: true }));
    await flushMicro();
    expect(streamGenerationMock).not.toHaveBeenCalled();
  });

  it('does not claim/open a new entry while the sidecar is recycling', async () => {
    const store = makeStore(2);
    store.dispatch(
      queueSlice.actions.setSnapshot({ entries: [entry()], paused: false, recycling: true }),
    );
    await flushMicro();
    expect(streamGenerationMock).not.toHaveBeenCalled();
    /* inFlight stays empty — the entry was never claimed. */
    expect(store.getState().queue.entries[0]?.status).toBe('queued');
  });

  it('waits for the cold-boot snapshot before opening anything', async () => {
    const store = makeStore(2);
    /* No setSnapshot yet → queue.loaded false → dispatcher idle even if a
       slice mutation fires. */
    holdChapterRows(store, 'book-A');
    await flushMicro();
    expect(streamGenerationMock).not.toHaveBeenCalled();
  });

  /* srv-11 — consecutive-IDENTICAL-failure circuit breaker. Run one worker so
     chapters fail strictly one at a time and the streak is deterministic. */
  describe('consecutive-failure circuit breaker (srv-11)', () => {
    /* Re-queue a failed entry so the single worker re-claims it and fails again,
       mirroring a wedged book where every chapter trips the same error. */
    function requeue(store: ReturnType<typeof makeStore>, id: string): void {
      queueEntries = queueEntries.map((e) =>
        e.id === id ? { ...e, status: 'queued', errorReason: null } : e,
      );
      store.dispatch(queueSlice.actions.setSnapshot({ entries: queueEntries, paused: false }));
    }

    const toasts = (store: ReturnType<typeof makeStore>) =>
      store.getState().notifications.toasts;

    it('does NOT trip on a single transient failure', async () => {
      const store = makeStore(1);
      seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
      await flushMicro();
      failStream('book-A', 3, 'sidecar 500');
      await flushMicro();

      expect(store.getState().queue.paused).toBe(false);
      expect(toasts(store).some((t) => t.dedupeKey?.startsWith('queue-failure-breaker'))).toBe(
        false,
      );
    });

    it('does NOT trip when consecutive failures carry DIFFERING reasons', async () => {
      const store = makeStore(1);
      seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
      await flushMicro();
      /* Three failures, each a different reason → streak keeps resetting to 1. */
      failStream('book-A', 3, 'sidecar 500');
      await flushMicro();
      requeue(store, 'a3');
      await flushMicro();
      failStream('book-A', 3, 'timeout');
      await flushMicro();
      requeue(store, 'a3');
      await flushMicro();
      failStream('book-A', 3, 'OOM');
      await flushMicro();

      expect(store.getState().queue.paused).toBe(false);
      expect(toasts(store).some((t) => t.dedupeKey?.startsWith('queue-failure-breaker'))).toBe(
        false,
      );
    });

    it('trips after THRESHOLD identical failures → pauses queue + toasts the book + reason', async () => {
      const store = makeStore(1);
      seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
      await flushMicro();

      /* Same reason three times in a row. */
      for (let i = 0; i < 3; i++) {
        failStream('book-A', 3, 'sidecar 500');
        await flushMicro();
        if (i < 2) {
          requeue(store, 'a3');
          await flushMicro();
        }
      }

      expect(store.getState().queue.paused).toBe(true);
      const tripped = toasts(store).find((t) =>
        t.dedupeKey?.startsWith('queue-failure-breaker'),
      );
      expect(tripped).toBeDefined();
      expect(tripped!.kind).toBe('error');
      /* #6424 -- no title known for this book, so the id is the fallback. */
      expect(tripped!.message).toContain('book "book-A" failed');
      expect(tripped!.message).toContain('sidecar 500');
    });

    it('#6424: the breaker toast names the book by its title, not its id', async () => {
      const store = makeStore(1);
      const bookId = 'castwright__standalones__the-coalfall-commission';
      store.dispatch(
        libraryActions.addBook({ bookId, title: 'The Coalfall Commission' } as LibraryBook),
      );
      seed(store, [entry({ id: 'a3', bookId, chapterId: 3 })]);
      await flushMicro();

      for (let i = 0; i < 3; i++) {
        failStream(bookId, 3, 'sidecar 500');
        await flushMicro();
        if (i < 2) {
          requeue(store, 'a3');
          await flushMicro();
        }
      }

      const tripped = toasts(store).find((t) =>
        t.dedupeKey?.startsWith('queue-failure-breaker'),
      );
      expect(tripped!.message).toContain('book "The Coalfall Commission" failed');
      expect(tripped!.message).not.toContain(bookId);
    });

    it('#6424: the breaker toast names the id when the known title is blank', async () => {
      const store = makeStore(1);
      store.dispatch(libraryActions.addBook({ bookId: 'book-A', title: '' } as LibraryBook));
      seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
      await flushMicro();

      for (let i = 0; i < 3; i++) {
        failStream('book-A', 3, 'sidecar 500');
        await flushMicro();
        if (i < 2) {
          requeue(store, 'a3');
          await flushMicro();
        }
      }

      const tripped = toasts(store).find((t) =>
        t.dedupeKey?.startsWith('queue-failure-breaker'),
      );
      expect(tripped!.message).toContain('book "book-A" failed');
    });

    it('#1263: voice-not-designed failures never trip the breaker, even 3 identical in a row', async () => {
      /* This is a deterministic per-book cast-config issue, not the
         "something's systemically wrong" signal the breaker exists to
         catch — it must not pause unrelated books' queues (the old
         awaiting_confirm park it replaced was ALSO breaker-exempt). */
      const store = makeStore(1);
      seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
      await flushMicro();

      for (let i = 0; i < 3; i++) {
        failStream('book-A', 3, 'No designed Qwen voice for Bob', 'voice-not-designed');
        await flushMicro();
        if (i < 2) {
          requeue(store, 'a3');
          await flushMicro();
        }
      }

      expect(store.getState().queue.paused).toBe(false);
      expect(toasts(store).some((t) => t.dedupeKey?.startsWith('queue-failure-breaker'))).toBe(
        false,
      );
      /* The entry still lingers as failed (Retry stays available) — only the
         streak-breaker participation is skipped, not the failure itself. */
      expect(store.getState().queue.entries.find((e) => e.id === 'a3')?.status).toBe('failed');
    });

    it('#2515: language-unset failures never trip the breaker', async () => {
      const store = makeStore(1);
      seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
      await flushMicro();

      failStream(
        'book-A',
        3,
        "This book's language has not been set. Choose it in Book settings before continuing.",
        'language-unset',
      );
      await flushMicro();
      expect(store.getState().queue.entries.find((e) => e.id === 'a3')?.status).toBe('failed');

      /* N2 fix: the FIRST language-unset failure arms book-A's pending-guard
         suppression even here, where no bus handler is mounted (emitLanguageGuard
         returns false). So — unlike #1263's voice-not-designed sibling above,
         which has no such suppression — a requeue of the SAME book cannot be
         reclaimed again until the TTL lapses; the loop that used to drive 3
         identical failures through can no longer get past the first one. That is
         the intended fix for the unbounded-drain bug N2 reported, and it only
         strengthens this test's actual claim (the breaker never trips on
         language-unset) since there is now no way to accumulate a streak at all. */
      requeue(store, 'a3');
      await flushMicro();
      expect(store.getState().queue.entries.find((e) => e.id === 'a3')?.status).toBe('queued');
      requeue(store, 'a3');
      await flushMicro();
      expect(store.getState().queue.entries.find((e) => e.id === 'a3')?.status).toBe('queued');

      expect(store.getState().queue.paused).toBe(false);
      expect(toasts(store).some((t) => t.dedupeKey?.startsWith('queue-failure-breaker'))).toBe(
        false,
      );
    });

    it('resets the streak on a successful chapter so prior failures do not accumulate', async () => {
      const store = makeStore(1);
      seed(store, [entry({ id: 'a3', bookId: 'book-A', chapterId: 3 })]);
      await flushMicro();

      /* Same single chapter, single worker: fail, fail (re-queued + re-claimed),
         then SUCCEED (reset), then fail once more. Streak peaks at 2 before the
         success clears it, then climbs back to 1 — never 3 identical-in-a-row. */
      failStream('book-A', 3, 'sidecar 500');
      await flushMicro();
      requeue(store, 'a3');
      await flushMicro();
      failStream('book-A', 3, 'sidecar 500');
      await flushMicro();
      requeue(store, 'a3');
      await flushMicro();
      /* This run succeeds — resets the book's streak. */
      completeStream('book-A', 3);
      await flushMicro();
      /* Re-enqueue the (now done-pruned) chapter and fail it once more. */
      queueEntries = [entry({ id: 'a3b', bookId: 'book-A', chapterId: 3 })];
      store.dispatch(queueSlice.actions.setSnapshot({ entries: queueEntries, paused: false }));
      await flushMicro();
      failStream('book-A', 3, 'sidecar 500');
      await flushMicro();

      expect(store.getState().queue.paused).toBe(false);
      expect(toasts(store).some((t) => t.dedupeKey?.startsWith('queue-failure-breaker'))).toBe(
        false,
      );
    });

    it('does not claim a second queued entry of a book with a pending language guard', async () => {
      /* Register a live bus handler so the runner's language-unset failure
         actually opens the pending guard (emitLanguageGuard returns false and
         the guard never opens when no handler is mounted — the runner's own
         suite mocks the return to true; here we drive the real runner, so we
         register the real seam's handler). */
      setLanguageGuardHandler(() => true);
      const store = makeStore(2);
      seed(store, [
        entry({ id: 'a1', bookId: 'book-A', chapterId: 1 }),
        entry({ id: 'a2', bookId: 'book-A', chapterId: 2 }),
      ]);
      await flushMicro();
      /* Both claimed initially (2 workers, 2 entries, same book — sibling
         chapters stream concurrently per this file's own header comment). */
      failStream('book-A', 1, "This book's language has not been set.", 'language-unset');
      await flushMicro();
      requeue(store, 'a1');
      await flushMicro();
      /* a1 is queued again, but book-A now has a pending guard (chapter 1's
         failure opened it) — STEP 2 must not re-claim a1. */
      expect(store.getState().queue.entries.find((e) => e.id === 'a1')?.status).toBe('queued');
    });

    it('does not claim a second queued entry of a book when the guard has no handler mounted (N2)', async () => {
      /* Deliberately no setLanguageGuardHandler call here — the default (and
         afterEach-restored) state is `null`, so emitLanguageGuard returns
         false: the exact gap the runner's own suite comment names
         ("emitLanguageGuard returns false and the guard never opens when no
         handler is mounted"). A selector matching no library book (e.g. a
         library fetch that failed at mount) hits the same false-return path.
         The suppression entry must still be armed on this branch — its job is
         to bound repeated attempts against the SAME book, not to gate on
         whether a modal happened to open this particular time — otherwise
         every chapter of book-A fails language-unset in turn with the streak
         breaker exempted (#2246) and nothing else bounds the drain. */
      const store = makeStore(2);
      seed(store, [
        entry({ id: 'a1', bookId: 'book-A', chapterId: 1 }),
        entry({ id: 'a2', bookId: 'book-A', chapterId: 2 }),
      ]);
      await flushMicro();
      failStream('book-A', 1, "This book's language has not been set.", 'language-unset');
      await flushMicro();
      requeue(store, 'a1');
      await flushMicro();
      /* a1 is queued again, but book-A now has a pending guard (armed even
         though emitLanguageGuard rejected) — STEP 2 must not re-claim a1. */
      expect(store.getState().queue.entries.find((e) => e.id === 'a1')?.status).toBe('queued');
    });
  });

  describe('loud-fallback gate', () => {
    it('does NOT /complete a claimed entry that the server parked on awaiting_confirm', async () => {
      const store = makeStore(2);
      seed(store, [entry({ id: 'a1', bookId: 'book-A', chapterId: 1 })]);
      await flushMicro();
      /* The dispatcher claimed + opened the stream (POST /start). */
      expect(openedBookIds()).toContain('book-A');

      /* Worker parks the chapter: real server ordering is a
         chapter_awaiting_fallback_confirm tick then idle, on the SAME
         response — nothing dispatches a queue-snapshot update in between (the
         frontend only learns of the park via the queue modal's own later
         GET/thunk). The dispatcher must recognise the park from the RUNNER,
         not by reading `queue.entries[].status`, which is still whatever the
         claim left it (`in_progress`) at this point (#1284). */
      parkStream('book-A', 1, [{ id: 'wren', name: 'Wren' }]);
      await flushMicro();

      /* Reconcile must NOT POST /complete for the parked entry — that would
         clobber it — and must leave it re-claimable once the snapshot catches
         up to awaiting_confirm (the modal's next GET/confirm reflects it). */
      expect(
        fetchMock.mock.calls.some((c) => String(c[0]) === '/api/queue/a1/complete'),
      ).toBe(false);
    });

    it('re-claims a parked entry once confirmed, even though the queue snapshot lags the park tick (#1284)', async () => {
      /* Unlike the test above, this does NOT pre-seed `status: 'awaiting_confirm'`
         before closing the stream — the real server sends the park tick and the
         idle tick over the SAME response with no queue-snapshot dispatch in
         between, so the frontend's local entry status is still whatever the
         claim left it (`in_progress`) when the dispatcher's reconcile runs. */
      const store = makeStore(2);
      seed(store, [entry({ id: 'a1', bookId: 'book-A', chapterId: 1 })]);
      await flushMicro();
      expect(openedChapterIds().filter((ids) => ids[0] === 1)).toHaveLength(1);

      /* #6598 — /start is lost, so no snapshot tells the page more. */
      fetchMock.mockImplementationOnce(async () => jsonResp({ error: 'down' }, 500));
      parkStream('book-A', 1, [{ id: 'wren', name: 'Wren' }]);
      await flushMicro();

      /* The park must not be mistaken for a completion, nor for a free entry. */
      expect(
        fetchMock.mock.calls.some((c) => String(c[0]) === '/api/queue/a1/complete'),
      ).toBe(false);
      expect(openedChapterIds().filter((ids) => ids[0] === 1)).toHaveLength(1);

      /* The user confirms via the modal: the server flips awaiting_confirm ->
         queued (fallbackConfirmed) and the modal's thunk dispatches the fresh
         snapshot — simulated here the same way `confirmFallbackEntry` would. */
      seed(store, [
        entry({ id: 'a1', bookId: 'book-A', chapterId: 1, status: 'queued', fallbackConfirmed: true }),
      ]);
      await flushMicro();

      /* Must be re-claimed — a second stream opens for chapter 1. Before the
         fix, the mistaken /complete poisoned the dispatcher's in-memory
         `completed` set, and since the entry never actually left the live
         queue (server no-ops /complete on an awaiting_confirm entry), nothing
         ever pruned it back out — the entry stayed blacklisted forever. */
      expect(openedChapterIds().filter((ids) => ids[0] === 1)).toHaveLength(2);
    });

    it('re-claims a parked chapter after confirm even when idle has not yet arrived (#3029)', async () => {
      /* Regression: the server's `chapter_awaiting_fallback_confirm` tick was
         recorded but the stream stayed open until the subsequent `idle` tick
         arrived. If the user confirmed before `idle` landed,
         `hasOpenStreamForChapter` returned true and STEP 2 skipped the
         freshly-queued entry — nothing re-triggered tick() until an unrelated
         action fired or the delayed `idle` finally arrived (could be minutes).
         Fix: close the stream immediately on the park tick so the handle is
         gone before any confirm can race it. */
      const store = makeStore(2);
      seed(store, [entry({ id: 'a1', bookId: 'book-A', chapterId: 1 })]);
      await flushMicro();
      expect(openedChapterIds().filter((ids) => ids[0] === 1)).toHaveLength(1);

      /* Park ONLY — no idle. In production the server sends both on the same
         SSE response, but network buffering or a stalled connection can delay
         the idle past the user's confirm click. */
      const onTick = findOnTick('book-A', 1);
      onTick({
        type: 'chapter_awaiting_fallback_confirm',
        chapterId: 1,
        fallbackCharacters: [{ id: 'wren', name: 'Wren' }],
      } as GenerationTick);
      await flushMicro();

      /* The park must not be mistaken for a completion. */
      expect(
        fetchMock.mock.calls.some((c) => String(c[0]) === '/api/queue/a1/complete'),
      ).toBe(false);

      /* The user confirms: server flips awaiting_confirm -> queued
         (fallbackConfirmed) and the thunk dispatches the fresh snapshot. */
      seed(store, [
        entry({ id: 'a1', bookId: 'book-A', chapterId: 1, status: 'queued', fallbackConfirmed: true }),
      ]);
      await flushMicro();

      /* Must be re-claimed — a second stream opens for chapter 1, even though
         no `idle` tick ever arrived for the first stream. Before the fix,
         hasOpenStreamForChapter still returned true and STEP 2 skipped the
         entry, leaving it stalled until an unrelated event woke the
         dispatcher. */
      expect(openedChapterIds().filter((ids) => ids[0] === 1)).toHaveLength(2);
    });

    it('threads fallbackConfirmed into the stream open for a confirmed entry', async () => {
      const store = makeStore(2);
      seed(store, [
        entry({ id: 'a1', bookId: 'book-A', chapterId: 1, fallbackConfirmed: true }),
      ]);
      await flushMicro();
      const call = streamGenerationMock.mock.calls.find((c) => {
        const a = c[0] as { bookId?: string };
        return a.bookId === 'book-A';
      });
      expect(call).toBeDefined();
      expect((call![0] as { fallbackConfirmed?: boolean }).fallbackConfirmed).toBe(true);
    });

    it('plan 285 — threads an entry review into the stream open; omits it otherwise', async () => {
      const review = { characterId: 'amy', triggeredBy: 'Amy voice change' };
      const store = makeStore(2);
      seed(store, [
        entry({ id: 'a1', bookId: 'book-A', chapterId: 1, review }),
        entry({ id: 'a2', bookId: 'book-B', chapterId: 2 }),
      ]);
      await flushMicro();
      const byBook = (b: string) =>
        streamGenerationMock.mock.calls.find((c) => (c[0] as { bookId?: string }).bookId === b)?.[0] as
          | { review?: unknown }
          | undefined;
      expect(byBook('book-A')?.review).toEqual(review);
      expect(byBook('book-B')).toBeDefined();
      expect(byBook('book-B')).not.toHaveProperty('review');
    });

    it('threads the entry modelKey override into the stream open (regenerate at a chosen tier)', async () => {
      const store = makeStore(2);
      store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b')); // session default
      seed(store, [entry({ id: 'a1', bookId: 'book-A', chapterId: 1, modelKey: 'qwen3-tts-1.7b' })]);
      await flushMicro();
      const call = streamGenerationMock.mock.calls.find(
        (c) => (c[0] as { bookId?: string }).bookId === 'book-A',
      );
      expect(call).toBeDefined();
      expect((call![0] as { modelKey?: string }).modelKey).toBe('qwen3-tts-1.7b');
    });

    it('falls back to the session ttsModelKey when the entry has no model override', async () => {
      const store = makeStore(2);
      store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b'));
      seed(store, [entry({ id: 'a1', bookId: 'book-A', chapterId: 1 })]);
      await flushMicro();
      const call = streamGenerationMock.mock.calls.find(
        (c) => (c[0] as { bookId?: string }).bookId === 'book-A',
      );
      expect((call![0] as { modelKey?: string }).modelKey).toBe('qwen3-tts-0.6b');
    });

    it('claims a queued entry sitting behind leftover awaiting_confirm entries on a fresh store (#3026)', async () => {
      /* A fresh page load starts the dispatcher's in-memory inFlight map empty
         (queue-dispatcher-middleware.ts:81), and STEP 2 skips any entry that
         isn't 'queued' (:228). So leftover awaiting_confirm entries from an
         earlier session must not block a real queued entry behind them. */
      const store = makeStore(2);
      seed(store, [
        entry({ id: 'a1', bookId: 'book-A', chapterId: 1, status: 'awaiting_confirm' }),
        entry({ id: 'a2', bookId: 'book-A', chapterId: 2, status: 'awaiting_confirm' }),
        entry({ id: 'a3', bookId: 'book-A', chapterId: 3, status: 'awaiting_confirm' }),
        entry({ id: 'q4', bookId: 'book-A', chapterId: 4, status: 'queued' }),
      ]);
      await flushMicro();

      expect(openedChapterIds()).toEqual([[4]]);
    });

    it('frees both worker slots when every in-flight chapter parks (#3026)', async () => {
      /* A parked chapter's stream handle is closed synchronously on the park
         tick (generation-stream-runner.ts:539), and the next reconcile frees
         the slot via takeChapterAwaitingConfirm (queue-dispatcher-middleware.ts
         :140-142). With 2 workers, parking both in-flight chapters must free
         both slots for the next queued entry, without any idle tick. */
      const store = makeStore(2);
      seed(store, [
        entry({ id: 'a1', bookId: 'book-A', chapterId: 1, status: 'queued' }),
        entry({ id: 'a2', bookId: 'book-A', chapterId: 2, status: 'queued' }),
        entry({ id: 'a3', bookId: 'book-A', chapterId: 3, status: 'queued' }),
      ]);
      await flushMicro();

      expect(openedChapterIds().filter((ids) => ids[0] === 1)).toHaveLength(1);
      expect(openedChapterIds().filter((ids) => ids[0] === 2)).toHaveLength(1);
      expect(openedChapterIds().filter((ids) => ids[0] === 3)).toHaveLength(0);

      parkStream('book-A', 1);
      parkStream('book-A', 2);
      await flushMicro();

      expect(openedChapterIds().filter((ids) => ids[0] === 3)).toHaveLength(1);
    });
  });
});
