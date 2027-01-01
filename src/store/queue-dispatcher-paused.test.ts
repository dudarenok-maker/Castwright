/* #6598 -- the server refuses a queued render with 409 `queue_paused` when the queue was paused
   somewhere this page has not heard of. The chapter was not started: it stays queued, the page shows
   the pause, and nothing else is tried until the user resumes.

   Drives the REAL path: `api.streamGeneration` (real fetch against a stubbed network), the real
   `createStreamRunner` and the real `queueDispatcherMiddleware`. Only the network is faked. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { configureStore, type Middleware } from '@reduxjs/toolkit';
import { nextQueueSeq, queueSlice, type QueueEntry } from './queue-slice';
import { chaptersSlice, chaptersActions, previewChapterComplete } from './chapters-slice';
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
import { api } from '../lib/api';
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
let previewsCompleted: unknown[] = [];
/* Entries the server renders: `/complete requeued` leaves them alone. */
let rendering = new Set<string>();
/* How many of the next `/complete` and plain reads of the queue answer 500. */
let failCompletes = 0;
let failReads = 0;
let reads = 0;
/* A Resume or Pause reaches the server only after this. */
let pauseGate: Promise<void> = Promise.resolve();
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
  previewsCompleted = [];
  rendering = new Set();
  failCompletes = 0;
  failReads = 0;
  reads = 0;
  pauseGate = Promise.resolve();
  answerGeneration = async () => {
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
        /* like the server: an accepted render marks its entry, a refusal puts it back; `/start` marks
           nothing by itself */
        const [from, to] =
          res.status === 409
            ? (['in_progress', 'queued'] as const)
            : (['queued', 'in_progress'] as const);
        queueEntries = queueEntries.map((e) =>
          e.id === entryId && e.status === from ? { ...e, status: to } : e,
        );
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
        await pauseGate;
        queuePaused = Boolean((JSON.parse(init!.body!) as { paused: boolean }).paused);
      } else if (u.endsWith('/complete')) {
        const body = JSON.parse(init!.body!) as { outcome?: string; errorReason?: string };
        if (body.outcome === 'failed') {
          failedWrites.push(id);
          queueEntries = queueEntries.map((e) => (e.id === id ? { ...e, status: 'failed' } : e));
        } else if (body.outcome === 'requeued') {
          queueEntries = queueEntries.map((e) =>
            e.id === id && e.status === 'in_progress' && !rendering.has(id)
              ? { ...e, status: 'queued' }
              : e,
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
    middleware: (g) =>
      g({ serializableCheck: false }).concat(
        queueDispatcherMiddleware(() => runner!),
        (() => (next) => (action) => {
          if (previewChapterComplete.match(action)) previewsCompleted.push(action.payload);
          return next(action);
        }) as Middleware,
      ),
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

  it('asks only until one read succeeds', async () => {
    vi.useFakeTimers();
    try {
      queuePaused = true;
      failCompletes = 1;
      const store = makeStore(1);
      seed(store, [entry('a1', 1)]);

      await vi.advanceTimersByTimeAsync(120_000);

      expect(reads).toBe(1);
      expect(store.getState().queue.paused).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  /* Two workers, both refused. The first refusal shows the pause, the user clicks Resume, and the
     second refusal is still on its way: it is older than the click and must not outlast it. */
  it.each([
    { name: 'the Resume is answered after it', resumeHeld: false, resumeFirst: false, lost: 0 },
    { name: 'its /complete overtakes the Resume', resumeHeld: true, resumeFirst: false, lost: 0 },
    { name: 'its /complete is lost and the read overtakes the Resume', resumeHeld: true, resumeFirst: false, lost: 1 },
    { name: 'the Resume is answered before it', resumeHeld: false, resumeFirst: true, lost: 0 },
  ])('a Resume during a second refusal is kept: $name', async ({ resumeHeld, resumeFirst, lost }) => {
    queuePaused = true;
    let sendSecond!: () => void;
    const second = new Promise<void>((r) => (sendSecond = r));
    answerGeneration = async (n) => {
      if (n === 2) await second;
      else await new Promise((r) => setTimeout(r, 25));
      return n <= 2 ? refusal() : sse({ type: 'idle' });
    };
    const store = makeStore(2);
    seed(store, [entry('a1', 1), entry('a2', 2)]);
    await vi.waitFor(() => expect(store.getState().queue.paused).toBe(true));
    await settle();
    expect(generationBodies).toHaveLength(2);

    let reachServer: () => void = () => {};
    if (resumeHeld) pauseGate = new Promise<void>((r) => (reachServer = r));
    failCompletes = lost;
    const resumed = resume(store);
    if (resumeFirst) await resumed;
    sendSecond();
    if (resumeHeld) await settle();
    expect(reads).toBe(lost);
    reachServer();
    await resumed;

    await vi.waitFor(() => expect(queueEntries).toEqual([]), { timeout: 1000 });
    expect(store.getState().queue.paused).toBe(false);
    expect(generationBodies).toHaveLength(4);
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
    await vi.waitFor(() => expect(generationBodies).toHaveLength(2), { timeout: 8000 });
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

/* The request, or its answer, was lost on the way: the page cannot know whether the server renders. */
describe('#6598 a render request that got no answer', () => {
  const lost = () => new TypeError('Failed to fetch');
  const mark = (id: string, status: QueueEntry['status']) => {
    queueEntries = queueEntries.map((e) => (e.id === id ? { ...e, status } : e));
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('never reached the server: the chapter is rendered by itself, before the next one, and never shown as failed', async () => {
    answerGeneration = async (n) => {
      if (n === 1) throw lost();
      return sse({ type: 'idle' });
    };
    const store = makeStore(1);
    openBook(store, [row(1), row(2)]);
    const logBefore = store.getState().changeLog.events.length;
    seed(store, [entry('a1', 1), entry('a2', 2)]);

    await pass(100);
    expect(store.getState().queue.entries.map((e) => e.status)).toEqual(['queued', 'queued']);
    expect(store.getState().chapters.chapters[0]).toEqual(row(1));
    expect(store.getState().changeLog.events).toHaveLength(logBefore);
    await pass(5000);

    expect(generationBodies.map((b) => b.queueEntryId)).toEqual(['a1', 'a1', 'a2']);
    expect(queueEntries).toEqual([]);
    expect(failedWrites).toEqual([]);
  });

  it('offline for a minute: a few requests, no failure stop, and everything starts when it is back', async () => {
    let offline = true;
    failCompletes = Infinity;
    answerGeneration = async () => {
      if (offline) throw lost();
      return sse({ type: 'idle' });
    };
    const store = makeStore(2);
    seed(store, three());

    await pass(60_000);
    expect(generationBodies).toHaveLength(2);
    expect(store.getState().notifications.toasts).toEqual([]);
    expect(store.getState().queue.paused).toBe(false);

    offline = false;
    failCompletes = 0;
    await pass(5000);
    expect(queueEntries).toEqual([]);
    expect(generationBodies).toHaveLength(5);
    expect(failedWrites).toEqual([]);
  });

  it('only the render requests are lost: one try per worker every two seconds', async () => {
    answerGeneration = async () => {
      throw lost();
    };
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);

    await pass(20_000);

    expect(generationBodies.length).toBeGreaterThan(5);
    expect(generationBodies.length).toBeLessThanOrEqual(11);
  });

  it('paused meanwhile: the chapter waits for Resume', async () => {
    answerGeneration = async (n) => {
      if (n > 1) return sse({ type: 'idle' });
      queuePaused = true;
      throw lost();
    };
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);

    await pass(30_000);
    expect(generationBodies).toHaveLength(1);
    expect(statuses()).toEqual(['queued']);
    expect(store.getState().queue.paused).toBe(true);

    await resume(store);
    await pass(100);
    expect(queueEntries).toEqual([]);
  });

  it('the server renders it: not started again, other chapters go on, and the row is done when it is', async () => {
    const audio = vi.spyOn(api, 'getChapterAudio').mockResolvedValue({ durationSec: 185 } as never);
    answerGeneration = async (n) => {
      if (n > 1) return sse({ type: 'idle' });
      rendering.add('a1');
      mark('a1', 'in_progress');
      throw lost();
    };
    const store = makeStore(1);
    const first = { ...row(1), state: 'queued', progress: 0, audioRenderedAt: undefined } as Chapter;
    openBook(store, [first, row(2)]);
    seed(store, [entry('a1', 1), entry('a2', 2)]);

    await pass(20_000);
    expect(generationBodies.map((b) => b.queueEntryId)).toEqual(['a1', 'a2']);
    expect(store.getState().queue.entries.map((e) => e.status)).toEqual(['in_progress']);
    expect(audio).not.toHaveBeenCalled();

    queueEntries = []; // rendered and saved
    await pass(5000);
    expect(generationBodies).toHaveLength(2);
    expect(store.getState().queue.entries).toEqual([]);
    expect(store.getState().chapters.chapters[0]).toMatchObject({ state: 'done', duration: '03:05' });
    expect(audio).toHaveBeenCalledTimes(1);

    await pass(60_000);
    expect(audio).toHaveBeenCalledTimes(1);
  });

  it('the server gave the render up when the page was gone: it starts again', async () => {
    answerGeneration = async (n) => {
      if (n > 1) return sse({ type: 'idle' });
      rendering.add('a1');
      mark('a1', 'in_progress');
      throw lost();
    };
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);
    await pass(10_000);
    expect(generationBodies).toHaveLength(1);

    rendering.clear();
    await pass(5000);
    expect(generationBodies).toHaveLength(2);
    expect(queueEntries).toEqual([]);
  });

  it.each([{ review: true }, { review: false }])(
    'a preview (review: $review) that was rendered without its page is looked up',
    async ({ review }) => {
      vi.spyOn(api, 'getChapterAudio').mockResolvedValue({ durationSec: 185 } as never);
      answerGeneration = async () => {
        queueEntries = []; // rendered and saved; the answer is lost
        throw lost();
      };
      const store = makeStore(1);
      const e = review ? { ...entry('a1', 1), review: { characterId: 'narrator' } } : entry('a1', 1);
      seed(store, [e as QueueEntry]);

      await pass(5000);

      expect(previewsCompleted).toEqual(review ? [{ bookId: 'book-A', chapterId: 1 }] : []);
    },
  );

  it('claimed again meanwhile: the page stops asking, the new render reports', async () => {
    answerGeneration = async (n) => {
      if (n > 1) return new Promise<Response>(() => {}); // still rendering
      rendering.add('a1');
      mark('a1', 'in_progress');
      throw lost();
    };
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);
    await pass(5000);
    const asked = () =>
      vi.mocked(fetch).mock.calls.filter(([u]) => String(u).endsWith('/complete')).length;
    expect(asked()).toBe(2);

    seed(store, [entry('a1', 1)]);
    await pass(20_000);

    expect(generationBodies).toHaveLength(2);
    expect(asked()).toBe(2);
  });

  it('removed from the queue meanwhile, without audio: the row stays as it was', async () => {
    vi.spyOn(api, 'getChapterAudio').mockRejectedValue(new Error('404'));
    answerGeneration = async () => {
      queueEntries = [];
      throw lost();
    };
    const store = makeStore(1);
    const first = { ...row(1), state: 'queued', progress: 0 } as Chapter;
    openBook(store, [first]);
    seed(store, [entry('a1', 1)]);

    await pass(10_000);

    expect(store.getState().chapters.chapters[0]).toEqual(first);
    expect(generationBodies).toHaveLength(1);
  });

  it('the connection goes during the render and stays away longer than the reconnects last', async () => {
    let offline = false;
    answerGeneration = async (n) => {
      if (offline) throw lost();
      if (n > 1) return sse({ type: 'idle' });
      offline = true;
      failCompletes = Infinity;
      return sse({ type: 'progress', chapterId: 1, characterId: 'narrator', progress: 0.5 });
    };
    const store = makeStore(1);
    openBook(store, [row(1)]);
    seed(store, [entry('a1', 1)]);
    await pass(18_000);
    expect(generationBodies).toHaveLength(5); // the render and its four reconnects

    offline = false;
    failCompletes = 0;
    await pass(5000);

    expect(generationBodies).toHaveLength(6);
    expect(queueEntries).toEqual([]);
    expect(failedWrites).toEqual([]);
  });

  it('a server that answers 500 is a failure of the chapter, as before', async () => {
    answerGeneration = async () => json({ error: 'broken' }, 500);
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);

    await pass(10_000);

    expect(generationBodies).toHaveLength(1);
    expect(failedWrites).toEqual(['a1']);
    expect(statuses()).toEqual(['failed']);
  });
});

describe('#6598 a refusal on a reconnect is newer than the first request', () => {
  it('a queue answer asked for between the two does not take the pause mark away', async () => {
    let refuse!: () => void;
    const gate = new Promise<void>((r) => (refuse = r));
    answerGeneration = async (n) => {
      if (n === 1)
        return sse({ type: 'progress', chapterId: 1, characterId: 'narrator', progress: 0.5 });
      await gate;
      queuePaused = true;
      return refusal();
    };
    const store = makeStore(1);
    seed(store, [entry('a1', 1)]);
    await vi.waitFor(() => expect(store.getState().queue.entries[0].status).toBe('in_progress'));
    const between = nextQueueSeq();
    await vi.waitFor(() => expect(generationBodies).toHaveLength(2), { timeout: 3000 });
    refuse();
    await vi.waitFor(() => expect(store.getState().queue.paused).toBe(true));

    store.dispatch(
      queueSlice.actions.setSnapshot({ entries: [], paused: false, requestSeq: between }),
    );

    expect(store.getState().queue.paused).toBe(true);
  });
});
