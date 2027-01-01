/* Integration test for the plan-111 queue-driven generation chain: both
 * middlewares + the shared runner + a stateful mock queue. Proves the override
 * replacement works end-to-end — user clicks start → requestStartGeneration
 * enqueues → the dispatcher claims + opens a stream — and the no-loop invariant
 * holds. */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { chaptersSlice } from './chapters-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { holdChapterRows } from './loaded-book-slice.test-helpers';
import { manuscriptSlice } from './manuscript-slice';
import { uiSlice } from './ui-slice';
import { changeLogSlice } from './change-log-slice';
import { castSlice } from './cast-slice';
import { revisionsSlice } from './revisions-slice';
import { analysisSlice } from './analysis-slice';
import { queueSlice, type QueueEntry } from './queue-slice';
import { accountSlice } from './account-slice';
import { setQueuePaused } from './queue-thunks';
import type { AppDispatch } from './index';
import { notificationsSlice } from './notifications-slice';
import { generationStreamMiddleware } from './generation-stream-middleware';
import { queueDispatcherMiddleware } from './queue-dispatcher-middleware';
import { createStreamRunner, type StreamRunner } from './generation-stream-runner';
import type { Chapter, GenerationTick } from '../lib/types';

const streamGenerationMock = vi.fn();
const cancelMock = vi.fn();
vi.mock('../lib/api', () => ({
  api: {
    streamGeneration: (args: unknown) => {
      streamGenerationMock(args);
      return cancelMock;
    },
    pauseGeneration: () => Promise.resolve(),
  },
}));

let queueEntries: QueueEntry[] = [];
let fetchMock: ReturnType<typeof vi.fn>;
/* The pause flag every mock queue snapshot carries, as the server's would. */
let serverPaused = false;
/* Set to a URL suffix to hold that one response back: it is computed when the request is sent and
   delivered when `releaseHeld` is called. */
let holdUrlSuffix: string | null = null;
let releaseHeld: (() => void) | null = null;

function jsonResp(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'OK',
    json: () => Promise.resolve(body),
  };
}

beforeEach(() => {
  queueEntries = [];
  serverPaused = false;
  holdUrlSuffix = null;
  releaseHeld = null;
  streamGenerationMock.mockClear();
  cancelMock.mockClear();
  fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const u = String(url);
    if (u.includes('/api/queue/enqueue')) {
      const incoming = (init?.body ? JSON.parse(init.body).entries : []) as QueueEntry[];
      const seen = new Set(queueEntries.map((e) => e.id));
      for (const e of incoming) if (seen.has(e.id)) return jsonResp({ error: 'dup' }, 409);
      queueEntries = [
        ...queueEntries,
        ...incoming.map(
          (e, i) => ({ ...e, status: 'queued', order: queueEntries.length + i }) as QueueEntry,
        ),
      ];
    } else if (init?.method === 'POST' && u.endsWith('/start')) {
      const id = u.split('/').slice(-2)[0];
      queueEntries = queueEntries.map((e) =>
        e.id === id ? ({ ...e, status: 'in_progress' } as QueueEntry) : e,
      );
    } else if (init?.method === 'POST' && u.endsWith('/complete')) {
      const id = u.split('/').slice(-2)[0];
      queueEntries = queueEntries.filter((e) => e.id !== id);
    } else if (init?.method === 'DELETE') {
      const id = u.split('/').pop();
      queueEntries = queueEntries.filter((e) => e.id !== id);
    }
    const res = jsonResp({ entries: queueEntries, paused: serverPaused });
    if (holdUrlSuffix && u.endsWith(holdUrlSuffix)) {
      holdUrlSuffix = null;
      return new Promise((resolve) => {
        releaseHeld = () => resolve(res);
      });
    }
    return res;
  });
  vi.stubGlobal('fetch', fetchMock);
});

function makeStore(generationWorkers = 2) {
  let runner: StreamRunner | null = null;
  const getRunner = (): StreamRunner => runner!;
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      chapters: chaptersSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      changeLog: changeLogSlice.reducer,
      cast: castSlice.reducer,
      revisions: revisionsSlice.reducer,
      analysis: analysisSlice.reducer,
      queue: queueSlice.reducer,
      account: accountSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
    preloadedState: {
      account: { ...accountSlice.getInitialState(), generationWorkers },
    },
    middleware: (gd) =>
      gd({ serializableCheck: false }).concat(
        generationStreamMiddleware(getRunner),
        queueDispatcherMiddleware(getRunner),
      ),
  });
  runner = createStreamRunner(store);
  return { store, getRunner };
}

const ch = (id: number, state: Chapter['state'] = 'queued'): Chapter =>
  ({
    id,
    title: `Chapter ${id}`,
    duration: '00:00',
    state,
    progress: 0,
    characters: { narrator: 'queued' },
  }) as Chapter;

async function flush(): Promise<void> {
  /* Generous flush — the first tick fires /start + /complete on
     reconcile, each a fetch → res.json() → setSnapshot chain that can re-tick. */
  for (let i = 0; i < 14; i++) await Promise.resolve();
}

describe('queue-driven generation integration (plan 111)', () => {
  it('explicit start enqueues the viewed book and the dispatcher opens one stream PER chapter', async () => {
    const { store } = makeStore();
    /* Cold-boot: queue loaded empty. */
    store.dispatch(queueSlice.actions.setSnapshot({ entries: [], paused: false }));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(1, 'done'), ch(2), ch(3)]));
    /* The user clicks "Approve cast & start generating" (plan 137 — the only
       action that enqueues). Until this fires, opening + seeding never queues. */
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await flush();

    /* explicit-start enqueued chapters 2 + 3; under queue-sole concurrency
       (N=2 preloaded) the dispatcher opens ONE stream PER chapter. */
    expect(streamGenerationMock).toHaveBeenCalledTimes(2);
    const calls = streamGenerationMock.mock.calls.map(
      (c) => c[0] as { bookId: string; chapterIds: number[] },
    );
    expect(calls.every((a) => a.bookId === 'b1')).toBe(true);
    /* One chapter per stream on the wire. */
    expect(calls.map((a) => a.chapterIds[0]).sort()).toEqual([2, 3]);
  });

  it('no regen loop — completing each chapter drains the queue and does not reopen', async () => {
    const { store } = makeStore();
    store.dispatch(queueSlice.actions.setSnapshot({ entries: [], paused: false }));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(1), ch(2)]));
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await flush();
    /* One stream per chapter (N=2 preloaded fills both). */
    expect(streamGenerationMock).toHaveBeenCalledTimes(2);

    /* Drive each chapter's own stream done + idle (per-stream onTick). */
    for (const call of streamGenerationMock.mock.calls) {
      const a = call[0] as { chapterIds: number[]; onTick: (e: GenerationTick) => void };
      a.onTick({ type: 'chapter_complete', chapterId: a.chapterIds[0] } as GenerationTick);
      a.onTick({ type: 'idle' } as GenerationTick);
    }
    await flush();

    /* Entries DELETEd, queue empty, and NO re-open of the done chapters. */
    expect(queueEntries).toHaveLength(0);
    expect(streamGenerationMock).toHaveBeenCalledTimes(2);
    expect(store.getState().chapters.activeStreams).toEqual({});
  });

  it('a queue_paused tick stops the next queued chapter from opening (#6420)', async () => {
    const { store } = makeStore(1);
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(1), ch(2)]));
    queueEntries = [1, 2].map(
      (chapterId, order) =>
        ({
          id: `e${chapterId}`,
          bookId: 'b1',
          chapterId,
          scope: 'this',
          addedAt: '2026-12-28T00:00:00.000Z',
          status: 'queued',
          order,
        }) as QueueEntry,
    );
    store.dispatch(queueSlice.actions.setSnapshot({ entries: queueEntries, paused: false }));
    await flush();
    expect(streamGenerationMock).toHaveBeenCalledTimes(1);

    const first = streamGenerationMock.mock.calls[0][0] as {
      onTick: (e: GenerationTick) => void;
    };
    first.onTick({
      type: 'chapter_failed',
      chapterId: 1,
      errorReason: 'The voice engine keeps restarting.',
      errorCode: 'recycle-storm',
    } as GenerationTick);
    /* The server has written the pause before it sends the tick. */
    serverPaused = true;
    first.onTick({ type: 'queue_paused', errorCode: 'recycle-storm' } as GenerationTick);
    first.onTick({ type: 'idle' } as GenerationTick);
    await flush();

    expect(streamGenerationMock.mock.calls.map((c) => (c[0] as { chapterIds: number[] }).chapterIds)).toEqual([[1]]);
  });

  /* Three queued chapters of one book, claimed by `workers` dispatcher workers. */
  async function startThreeChapters(workers: number) {
    const { store } = makeStore(workers);
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(1), ch(2), ch(3)]));
    queueEntries = [1, 2, 3].map(
      (chapterId, order) =>
        ({
          id: `e${chapterId}`,
          bookId: 'b1',
          chapterId,
          scope: 'this',
          addedAt: '2026-12-28T00:00:00.000Z',
          status: 'queued',
          order,
        }) as QueueEntry,
    );
    store.dispatch(queueSlice.actions.setSnapshot({ entries: queueEntries, paused: false }));
    await flush();
    expect(streamGenerationMock).toHaveBeenCalledTimes(workers);
    return store;
  }

  const send = (call: number, tick: Record<string, unknown>) =>
    (streamGenerationMock.mock.calls[call][0] as { onTick: (e: GenerationTick) => void }).onTick(
      tick as unknown as GenerationTick,
    );
  const finishChapter = (call: number, chapterId: number) => {
    send(call, { type: 'chapter_complete', chapterId });
    send(call, { type: 'idle' });
  };
  const stormFailure = (chapterId: number) => ({
    type: 'chapter_failed',
    chapterId,
    errorReason: 'The voice engine kept restarting while rendering this chapter.',
    errorCode: 'recycle-storm',
    queueEntryId: `e${chapterId}`,
  });
  const queuePausedTick = { type: 'queue_paused', errorCode: 'recycle-storm' };
  const openedChapters = () =>
    streamGenerationMock.mock.calls.map((c) => (c[0] as { chapterIds: number[] }).chapterIds);

  it('two workers: a sibling closing before queue_paused arrives claims no third chapter (#6420)', async () => {
    await startThreeChapters(2);
    /* The server has written the pause before it sends any frame about the storm. */
    serverPaused = true;
    send(0, stormFailure(1));
    finishChapter(1, 2);
    await flush();
    send(0, queuePausedTick);
    send(0, { type: 'idle' });
    await flush();

    expect(openedChapters()).toEqual([[1], [2]]);
  });

  it('two workers: a sibling closing after queue_paused claims no third chapter (#6420)', async () => {
    await startThreeChapters(2);
    serverPaused = true;
    send(0, queuePausedTick);
    send(0, stormFailure(1));
    finishChapter(1, 2);
    send(0, { type: 'idle' });
    await flush();

    expect(openedChapters()).toEqual([[1], [2]]);
  });

  it('a snapshot requested before the storm cannot undo the pause; a later one can (#6420)', async () => {
    /* e2's /start is answered with the pre-pause snapshot, and late. */
    holdUrlSuffix = '/api/queue/e2/start';
    const store = await startThreeChapters(2);
    send(1, { type: 'progress', chapterId: 2, characterId: 'narrator', progress: 0.1 } as GenerationTick);
    await flush();
    serverPaused = true;
    send(0, stormFailure(1));
    releaseHeld!();
    await flush();
    expect(store.getState().queue.paused).toBe(true);
    finishChapter(1, 2);
    await flush();
    expect(openedChapters()).toEqual([[1], [2]]);

    /* The server stays the source of truth: the user's Resume is a later request. */
    serverPaused = false;
    await (store.dispatch as unknown as AppDispatch)(setQueuePaused(false));
    await flush();
    expect(openedChapters()).toEqual([[1], [2], [3]]);
  });

  it('three storms on one book, with two Resumes, raise one paused toast each (#6420)', async () => {
    const store = await startThreeChapters(1);
    for (let n = 0; n < 3; n++) {
      expect(streamGenerationMock).toHaveBeenCalledTimes(n + 1);
      serverPaused = true;
      send(n, queuePausedTick);
      send(n, stormFailure(n + 1));
      send(n, { type: 'idle' });
      await flush();
      const messages = store.getState().notifications.toasts.map((t) => t.message);
      expect(messages.filter((m) => /paused/i.test(m))).toEqual([
        expect.stringMatching(/^Queue paused/),
      ]);
      if (n === 2) break;
      for (const t of store.getState().notifications.toasts) {
        store.dispatch(notificationsSlice.actions.dismissToast(t.id));
      }
      serverPaused = false;
      await (store.dispatch as unknown as AppDispatch)(setQueuePaused(false));
      await flush();
    }
  });
});
