/* #6598 -- the server refuses a queued render with 409 `queue_paused` when the queue was paused
   somewhere this page has not heard of. The chapter was not started: it stays queued, the page shows
   the pause, and nothing else is tried until the user resumes.

   Drives the REAL path: `api.streamGeneration` (real fetch against a stubbed network), the real
   `createStreamRunner` and the real `queueDispatcherMiddleware`. Only the network is faked. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { queueSlice, type QueueEntry } from './queue-slice';
import { chaptersSlice, chaptersActions } from './chapters-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { holdChapterRows } from './loaded-book-slice.test-helpers';
import { revisionsSlice } from './revisions-slice';
import { uiSlice, uiActions } from './ui-slice';
import { accountSlice } from './account-slice';
import { notificationsSlice } from './notifications-slice';
import { changeLogSlice } from './change-log-slice';
import { analysisSlice } from './analysis-slice';
import type { Chapter } from '../lib/types';
import { queueDispatcherMiddleware } from './queue-dispatcher-middleware';
import { createStreamRunner, type StreamRunner } from './generation-stream-runner';
import { setQueuePaused } from './queue-thunks';
import type { AppDispatch } from './index';

const SENTENCE = 'The queue is paused, so this chapter was not started. Resume the queue to render it.';

const entry = (id: string, chapterId: number): QueueEntry => ({
  id,
  bookId: 'book-A',
  chapterId,
  scope: 'this',
  addedAt: '2026-12-28T00:00:00.000Z',
  status: 'queued',
  order: chapterId,
});
const three = () => [entry('a1', 1), entry('a2', 2), entry('a3', 3)];

const row = (id: number): Chapter =>
  ({
    id,
    title: `Chapter ${id}`,
    duration: '04:12',
    state: 'done',
    progress: 1,
    characters: { narrator: 'done' },
    completedSentenceIds: [1, 2],
    audioRenderedAt: '2026-12-20T00:00:00.000Z',
  }) as Chapter;

let queueEntries: QueueEntry[] = [];
let queuePaused = false;
let generationBodies: Array<Record<string, unknown>> = [];
let failedWrites: string[] = [];
/* How many of the next `/complete` and plain reads of the queue answer 500. */
let failCompletes = 0;
let failReads = 0;
let reads = 0;
/* Answers one `/generation` POST; the default is the server's: 409 while paused, else an empty run. */
let answerGeneration: (postNumber: number) => Promise<Response>;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const sse = (...frames: unknown[]): Response =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
const refusal = () => json({ error: SENTENCE, code: 'queue_paused' }, 409);

beforeEach(() => {
  queueEntries = [];
  queuePaused = false;
  generationBodies = [];
  failedWrites = [];
  failCompletes = 0;
  failReads = 0;
  reads = 0;
  answerGeneration = async () => {
    /* a refusal takes a round-trip, so the claim's `/start` lands first, as on a real server */
    await new Promise((r) => setTimeout(r, 25));
    return queuePaused ? refusal() : sse({ type: 'idle' });
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const u = String(url);
      if (/\/generation$/.test(u)) {
        generationBodies.push(JSON.parse(init!.body!) as Record<string, unknown>);
        const entryId = generationBodies.at(-1)!.queueEntryId;
        const res = await answerGeneration(generationBodies.length);
        /* like the server: the refusal itself puts the entry back */
        if (res.status === 409) {
          queueEntries = queueEntries.map((e) =>
            e.id === entryId && e.status === 'in_progress' ? { ...e, status: 'queued' } : e,
          );
        }
        return res;
      }
      if (u.endsWith('/api/queue')) {
        reads += 1;
        if (failReads > 0) {
          failReads -= 1;
          return json({ error: 'down' }, 500);
        }
      }
      if (u.endsWith('/complete') && failCompletes > 0) {
        failCompletes -= 1;
        return json({ error: 'down' }, 500);
      }
      const id = u.split('/').slice(-2)[0];
      if (u.endsWith('/api/queue/pause')) {
        queuePaused = Boolean((JSON.parse(init!.body!) as { paused: boolean }).paused);
      } else if (u.endsWith('/start') && !queuePaused) {
        queueEntries = queueEntries.map((e) => (e.id === id ? { ...e, status: 'in_progress' } : e));
      } else if (u.endsWith('/complete')) {
        const body = JSON.parse(init!.body!) as { outcome?: string; errorReason?: string };
        if (body.outcome === 'failed') {
          failedWrites.push(id);
          queueEntries = queueEntries.map((e) => (e.id === id ? { ...e, status: 'failed' } : e));
        } else if (body.outcome === 'requeued') {
          queueEntries = queueEntries.map((e) =>
            e.id === id && e.status === 'in_progress' ? { ...e, status: 'queued' } : e,
          );
        } else {
          queueEntries = queueEntries.filter((e) => e.id !== id);
        }
      }
      return json({ entries: queueEntries, paused: queuePaused });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeStore(generationWorkers = 2) {
  let runner: StreamRunner | null = null;
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      queue: queueSlice.reducer,
      chapters: chaptersSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      revisions: revisionsSlice.reducer,
      account: accountSlice.reducer,
      notifications: notificationsSlice.reducer,
      analysis: analysisSlice.reducer,
      changeLog: changeLogSlice.reducer,
    },
    preloadedState: { account: { ...accountSlice.getInitialState(), generationWorkers } },
    middleware: (g) => g({ serializableCheck: false }).concat(queueDispatcherMiddleware(() => runner!)),
  });
  runner = createStreamRunner(store);
  return store;
}
type Store = ReturnType<typeof makeStore>;

/* The page has not heard of any pause: its own snapshot says running. */
function seed(store: Store, entries: QueueEntry[]): void {
  queueEntries = [...entries];
  store.dispatch(queueSlice.actions.setSnapshot({ entries: queueEntries, paused: false }));
}
function openBook(store: Store, rows: Chapter[]): void {
  store.dispatch(chaptersActions.setChapters(rows));
  holdChapterRows(store, 'book-A');
}
const resume = (store: Store) => (store.dispatch as AppDispatch)(setQueuePaused(false));
const statuses = () => queueEntries.map((e) => e.status);
const settle = () => new Promise((r) => setTimeout(r, 200));

describe('#6598 a 409 queue_paused render refusal', () => {
  it('three chapters, two workers: only the sent requests are refused, all stay queued, the page shows the pause', async () => {
    /* paused after the claims, so no `/start` answer tells the page: only the refusal can */
    answerGeneration = async () => {
      await new Promise((r) => setTimeout(r, 25));
      queuePaused = true;
      return refusal();
    };
    const store = makeStore(2);
    const rows = [row(1), row(2), row(3)];
    openBook(store, rows);
    seed(store, three());

    await vi.waitFor(() => expect(store.getState().queue.paused).toBe(true));
    await settle();

    expect(generationBodies).toHaveLength(2);
    expect(statuses()).toEqual(['queued', 'queued', 'queued']);
    expect(failedWrites).toEqual([]);
    expect(store.getState().chapters.chapters).toEqual(rows);
    expect(store.getState().notifications.toasts).toEqual([]);
  });

  it('three refusals in a row trip no failure stop and write no change-log line', async () => {
    queuePaused = true;
    const store = makeStore(3);
    openBook(store, [row(1), row(2), row(3)]);
    const logBefore = store.getState().changeLog.events.length;
    seed(store, three());

    await vi.waitFor(() => expect(generationBodies).toHaveLength(3));
    await settle();

    expect(statuses()).toEqual(['queued', 'queued', 'queued']);
    expect(failedWrites).toEqual([]);
    expect(store.getState().notifications.toasts).toEqual([]);
    expect(store.getState().changeLog.events).toHaveLength(logBefore);
  });

  it('starts the refused chapter at once when the user resumes', async () => {
    queuePaused = true;
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);
    await vi.waitFor(() => expect(store.getState().queue.paused).toBe(true));
    await settle();
    expect(generationBodies).toHaveLength(1);

    await resume(store);

    /* well inside the 5 s a busy book is held off */
    await vi.waitFor(() => expect(generationBodies).toHaveLength(2), { timeout: 1000 });
    await vi.waitFor(() => expect(queueEntries).toEqual([]));
  });

  it('claims the chapter again when the queue was resumed before the refusal arrived', async () => {
    answerGeneration = async (n) => {
      await new Promise((r) => setTimeout(r, 25));
      return n === 1 ? refusal() : sse({ type: 'idle' });
    };
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);

    await vi.waitFor(() => expect(queueEntries).toEqual([]), { timeout: 1000 });
    expect(generationBodies).toHaveLength(2);
    expect(store.getState().queue.paused).toBe(false);
  });

  it('asks for the queue again when /complete fails, so a queue that runs again is not shown as paused', async () => {
    failCompletes = 1;
    answerGeneration = async (n) => {
      await new Promise((r) => setTimeout(r, 25));
      return n === 1 ? refusal() : sse({ type: 'idle' });
    };
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);

    await vi.waitFor(() => expect(queueEntries).toEqual([]), { timeout: 1000 });
    expect(reads).toBe(1);
    expect(generationBodies).toHaveLength(2);
    expect(store.getState().queue.paused).toBe(false);
  });

  it('stops asking after three reads when the server stays down', async () => {
    vi.useFakeTimers();
    try {
      queuePaused = true;
      failCompletes = Infinity;
      failReads = Infinity;
      const store = makeStore(1);
      seed(store, [entry('a1', 1)]);

      await vi.advanceTimersByTimeAsync(120_000);

      expect(reads).toBe(3);
      expect(generationBodies).toHaveLength(1);
      expect(store.getState().notifications.toasts).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a row hydrated after the claim alone (no pre-claim row to restore)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    queuePaused = true;
    answerGeneration = async () => {
      await gate;
      return refusal();
    };
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);
    await vi.waitFor(() => expect(generationBodies).toHaveLength(1));

    openBook(store, [row(1)]);
    release();

    await vi.waitFor(() => expect(statuses()).toEqual(['queued']));
    await settle();
    expect(store.getState().chapters.chapters[0]).toEqual(row(1));
  });

  it('refused on a reconnect, after progress was shown: the row goes back to before the claim', async () => {
    answerGeneration = async (n) => {
      await new Promise((r) => setTimeout(r, 25));
      if (n > 1) return refusal();
      queuePaused = true; // paused elsewhere while the stream was up; then the stream drops
      return sse({ type: 'progress', chapterId: 1, characterId: 'narrator', progress: 0.5 });
    };
    const store = makeStore(1);
    openBook(store, [row(1)]);
    seed(store, [entry('a1', 1)]);

    await vi.waitFor(() => expect(store.getState().chapters.chapters[0].progress).toBe(0.5));
    await vi.waitFor(() => expect(store.getState().queue.paused).toBe(true), { timeout: 8000 });
    await vi.waitFor(() => expect(statuses()).toEqual(['queued']));
    await settle();

    expect(generationBodies).toHaveLength(2);
    expect(store.getState().chapters.chapters[0]).toEqual(row(1));
    expect(failedWrites).toEqual([]);
  }, 15000);

  it('keeps the preview of a refused A/B entry and renders it after Resume', async () => {
    queuePaused = true;
    const store = makeStore(1);
    const preview = {
      bookId: 'book-A',
      characterId: 'narrator',
      previewChapterId: 1,
      remainingChapterIds: [2],
      reason: 'voice',
      note: '',
    };
    store.dispatch(uiActions.setPreviewRegen(preview));
    seed(store, [{ ...entry('a1', 1), review: { characterId: 'narrator' } } as unknown as QueueEntry]);
    await vi.waitFor(() => expect(store.getState().queue.paused).toBe(true));
    await settle();
    expect(store.getState().ui.previewRegen).toEqual(preview);

    answerGeneration = () => new Promise<Response>(() => {}); // still rendering
    await resume(store);

    await vi.waitFor(() => expect(generationBodies).toHaveLength(2), { timeout: 1000 });
    expect(generationBodies[1].review).toEqual({ characterId: 'narrator' });
    expect(store.getState().ui.previewRegen).toEqual(preview);
  });
});
