// Pairs with docs/features/archive/111-queue-worker-pool.md (wave 3).
//
// The plan-111 middleware is no longer a stream-opener — the queue dispatcher
// is the sole opener and the runner self-drives ticks. This middleware now
// owns: EXPLICIT-START ENQUEUE (on the `ui/requestStartGeneration` intent ONLY,
// enqueue the viewed book's pending chapters so the dispatcher drains them —
// plan 137 made this explicit so opening/re-opening a book never auto-starts),
// the HALT path, and the plan-114 PROFILE-REGEN PREVIEW GATE (open the A/B
// player when the previewed chapter completes). These tests cover exactly those.

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { chaptersSlice, previewChapterComplete } from './chapters-slice';
import { manuscriptSlice, manuscriptActions } from './manuscript-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { holdChapterRows } from './loaded-book-slice.test-helpers';
import { uiSlice } from './ui-slice';
import { changeLogSlice } from './change-log-slice';
import { castSlice } from './cast-slice';
import { revisionsSlice } from './revisions-slice';
import { notificationsSlice } from './notifications-slice';
import { librarySlice } from './library-slice';
import { analysisSlice, analysisActions } from './analysis-slice';
import { queueSlice } from './queue-slice';
import { accountSlice } from './account-slice';
import { configSlice } from './config-slice';
import { generationStreamMiddleware } from './generation-stream-middleware';
import { revisionPlayerMiddleware } from './revision-player-middleware';
import { createStreamRunner, type StreamRunner } from './generation-stream-runner';
import { approvePreviewSideEffects } from './preview-thunks';
import type { Chapter } from '../lib/types';

const streamGenerationMock = vi.fn();
const cancelMock = vi.fn();
const pauseGenerationMock = vi.fn();
const { pollRevisionsMock, getChapterAudioPreviousMock } = vi.hoisted(() => ({
  pollRevisionsMock: vi.fn(),
  getChapterAudioPreviousMock: vi.fn(),
}));
let fetchMock: ReturnType<typeof vi.fn>;

vi.mock('../lib/api', () => ({
  api: {
    streamGeneration: (args: unknown) => {
      streamGenerationMock(args);
      return cancelMock;
    },
    pauseGeneration: (args: unknown) => {
      pauseGenerationMock(args);
      return Promise.resolve();
    },
    pollRevisions: (args: unknown) => pollRevisionsMock(args),
    getChapterAudioPrevious: (args: unknown) => getChapterAudioPreviousMock(args),
  },
}));

/* enqueueQueueEntries POSTs /api/queue/enqueue via global fetch. Capture the
   body so tests can assert what got auto-enqueued; echo it back as the
   snapshot so the queue slice updates. */
function jsonResp(body: unknown) {
  return { ok: true, status: 200, json: () => Promise.resolve(body) };
}

beforeEach(() => {
  streamGenerationMock.mockClear();
  cancelMock.mockClear();
  pauseGenerationMock.mockClear();
  fetchMock = vi.fn(async (_url: string, init?: { body?: string }) => {
    const entries = init?.body ? (JSON.parse(init.body).entries ?? []) : [];
    return jsonResp({ entries, paused: false });
  });
  vi.stubGlobal('fetch', fetchMock);
});

function makeStore(opts: { watcher?: boolean } = {}) {
  let runner: StreamRunner | null = null;
  const getRunner = (): StreamRunner => runner!;
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      chapters: chaptersSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      changeLog: changeLogSlice.reducer,
      cast: castSlice.reducer,
      config: configSlice.reducer,
      revisions: revisionsSlice.reducer,
      notifications: notificationsSlice.reducer,
      library: librarySlice.reducer,
      analysis: analysisSlice.reducer,
      queue: queueSlice.reducer,
      account: accountSlice.reducer,
    },
    middleware: (gd) =>
      gd().concat(...(opts.watcher ? [revisionPlayerMiddleware] : []), generationStreamMiddleware(getRunner)),
  });
  runner = createStreamRunner(store);
  return { store, getRunner };
}

const ch = (id: number, overrides: Partial<Chapter> = {}): Chapter =>
  ({
    id,
    title: `Chapter ${id}`,
    duration: '00:00',
    state: 'queued',
    progress: 0,
    characters: { narrator: 'queued' },
    ...overrides,
  }) as Chapter;

/* Mirror Layout's per-book hydration: claim the book, then set its rows.
   `queue.loaded` must be true so the enqueue-on-work gate (and a future
   dispatcher) treat the queue as authoritative. */
function seedBook(store: ReturnType<typeof makeStore>['store'], bookId: string, chapters: Chapter[]) {
  store.dispatch(queueSlice.actions.setSnapshot({ entries: [], paused: false }));
  holdChapterRows(store, bookId);
  store.dispatch(chaptersSlice.actions.setChapters(chapters));
}

function enqueueCalls() {
  return fetchMock.mock.calls.filter((c) => String(c[0]).includes('/api/queue/enqueue'));
}

describe('generationStreamMiddleware — enqueue-on-work (explicit-start intent)', () => {
  it('enqueues the viewed book’s non-excluded queued/in_progress chapters on requestStartGeneration', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    seedBook(store, 'b1', [
      ch(1, { state: 'done', progress: 1 }),
      ch(2, { state: 'in_progress', progress: 0.3 }),
      ch(3, { state: 'queued' }),
      ch(4, { state: 'queued', excluded: true }),
    ]);
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    const calls = enqueueCalls();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const body = JSON.parse(calls[calls.length - 1][1].body);
    /* Only the non-excluded, not-done rows (2 + 3), scope 'this', deterministic ids. */
    expect(body.entries.map((e: { chapterId: number }) => e.chapterId).sort()).toEqual([2, 3]);
    expect(body.entries.every((e: { scope: string }) => e.scope === 'this')).toBe(true);
    expect(body.entries.map((e: { id: string }) => e.id)).toContain('autowork-b1-2');
    /* Never opens a stream directly — the dispatcher does that. */
    expect(streamGenerationMock).not.toHaveBeenCalled();
  });

  it('skips "Not queued" (held) chapters on requestStartGeneration (Bug 1: Resume must not re-add them)', async () => {
    /* The user deleted ch3 from the queue → it's held. A later Resume /
       auto-work trigger must leave it out, or the delete is futile. */
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    seedBook(store, 'b1', [
      ch(2, { state: 'queued' }),
      ch(3, { state: 'queued', held: true }),
    ]);
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    const calls = enqueueCalls();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const body = JSON.parse(calls[calls.length - 1][1].body);
    expect(body.entries.map((e: { chapterId: number }) => e.chapterId)).toEqual([2]);
  });

  it('does NOT enqueue when the queue is globally paused (guard holds even on explicit start)', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(queueSlice.actions.setSnapshot({ entries: [], paused: true }));
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(1, { state: 'queued' })]));
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls()).toHaveLength(0);
  });

  it('does NOT re-enqueue chapters already represented in the queue', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(
      queueSlice.actions.setSnapshot({
        entries: [
          {
            id: 'existing-b1-1',
            bookId: 'b1',
            chapterId: 1,
            scope: 'this',
            status: 'queued',
            order: 0,
            addedAt: '2026-01-01T00:00:00Z',
          },
        ],
        paused: false,
      }),
    );
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(1, { state: 'queued' })]));
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    /* Chapter 1 is already queued → nothing new enqueued. */
    const lastBody = enqueueCalls()
      .map((c) => JSON.parse(c[1].body))
      .pop();
    if (lastBody) expect(lastBody.entries).toHaveLength(0);
  });

  it('does NOT enqueue while a local analysis is alive on the same book (reverse-analyzer guard holds on explicit start)', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(
      analysisActions.setActiveStream({
        bookId: 'b1',
        engine: 'local',
        state: 'running',
        model: 'qwen3.5:4b',
        phase: 'phase1',
        done: 1,
        total: 5,
        lastTickAt: Date.now(),
      } as never),
    );
    seedBook(store, 'b1', [ch(1, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls()).toHaveLength(0);
  });

  it('#3084 — holds on explicit start while an endpoint analysis on a GPU is alive on the same book', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(analysisActions.setActiveStream({ bookId: 'b1', engine: 'openai', gpu: 'any', state: 'running', model: 'openai:lab::m', phase: 'phase1', done: 1, total: 5, lastTickAt: Date.now() } as never));
    seedBook(store, 'b1', [ch(1, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls()).toHaveLength(0);
  });

  it('#3710 F4 — the hold reads the SESSION model (ui.ttsModelKey), not the account default', async () => {
    const { store } = makeStore();
    const knob = (key: string, effective: string) => ({ key, effective, source: 'override', locked: false, overridden: true });
    store.dispatch({
      type: 'config/fetch/fulfilled',
      payload: {
        groups: [],
        descriptors: [],
        values: { 'tts.kokoro.device': knob('tts.kokoro.device', 'cpu'), 'tts.qwen.device': knob('tts.qwen.device', 'cuda:0') },
        cudaEnvShadow: false,
        envCleanupCandidates: [],
      },
    });
    store.dispatch({ type: 'account/fetch/fulfilled', payload: { defaultTtsModelKey: 'kokoro-v1', resolvedTtsModelKey: 'kokoro-v1' } });
    store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b'));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(analysisActions.setActiveStream({ bookId: 'b1', engine: 'openai', gpu: 'cuda:0', state: 'running', model: 'openai:lab::m', phase: 'phase1', done: 1, total: 5, lastTickAt: Date.now() } as never));
    seedBook(store, 'b1', [ch(1, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls()).toHaveLength(0);
  });

  /* #3710 F4 / review pass 2 — a per-character pin can route a line to another engine than the session's. */
  const pinStore = (pinnedEngine: 'qwen' | 'gemini') => {
    const { store } = makeStore();
    const knob = (key: string, effective: string) => ({ key, effective, source: 'override', locked: false, overridden: true });
    store.dispatch({
      type: 'config/fetch/fulfilled',
      payload: {
        groups: [],
        descriptors: [],
        values: { 'tts.kokoro.device': knob('tts.kokoro.device', 'cpu'), 'tts.qwen.device': knob('tts.qwen.device', 'cuda:0') },
        cudaEnvShadow: false,
        envCleanupCandidates: [],
      },
    });
    store.dispatch(uiSlice.actions.setTtsModelKey('kokoro-v1'));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(castSlice.actions.hydrateCharacters([{ id: 'ann', name: 'Ann', ttsEngine: pinnedEngine } as never]));
    store.dispatch(analysisActions.setActiveStream({ bookId: 'b1', engine: 'openai', gpu: 'cuda:0', state: 'running', model: 'openai:lab::m', phase: 'phase1', done: 1, total: 5, lastTickAt: Date.now() } as never));
    seedBook(store, 'b1', [ch(1, { state: 'queued' })]);
    return store;
  };

  it('#3710 F4 — a character pinned to a local engine on the endpoint’s card holds the start, though the session model is on the CPU', async () => {
    pinStore('qwen').dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls()).toHaveLength(0);
  });

  it('#3710 review pass 2 — a Gemini-pinned character holds no card, so a CPU session still starts', async () => {
    pinStore('gemini').dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls().length).toBeGreaterThanOrEqual(1);
  });

  it('#3084 — enqueues when the endpoint analysis runs on gpu none', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(analysisActions.setActiveStream({ bookId: 'b1', engine: 'openai', gpu: 'none', state: 'running', model: 'openai:lab::m', phase: 'phase1', done: 1, total: 5, lastTickAt: Date.now() } as never));
    seedBook(store, 'b1', [ch(1, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls().length).toBeGreaterThanOrEqual(1);
  });

  it('#3084 wave 3d review pass 4 (J) — an endpoint analysis on gpu none that switched to Ollama holds the start without a reload', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(analysisActions.setActiveStream({ bookId: 'b1', manuscriptId: 'm1', engine: 'openai', gpu: 'none', state: 'running', model: 'openai:lab::m', phase: 'phase1', done: 1, total: 5, lastTickAt: Date.now() } as never));
    store.dispatch(analysisActions.applyAnalysisSnapshotTick({ manuscriptId: 'm1', engine: 'local' }));
    seedBook(store, 'b1', [ch(1, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls()).toHaveLength(0);
  });

  it('DOES enqueue on explicit start when the analysis is remote (gemini — no GPU contention)', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(
      analysisActions.setActiveStream({
        bookId: 'b1',
        engine: 'gemini',
        state: 'running',
        model: 'gemini-3.1-flash-lite',
        phase: 'phase1',
        done: 1,
        total: 5,
        lastTickAt: Date.now(),
      } as never),
    );
    seedBook(store, 'b1', [ch(1, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls().length).toBeGreaterThanOrEqual(1);
  });

  it('fe-46 — stamps fallbackConfirmed on every fresh entry when the proceed-anyway payload is set', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    seedBook(store, 'b1', [ch(1, { state: 'queued' }), ch(2, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.requestStartGeneration({ fallbackConfirmed: true }));
    await Promise.resolve();
    const calls = enqueueCalls();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const body = JSON.parse(calls[calls.length - 1][1].body);
    expect(body.entries).toHaveLength(2);
    expect(body.entries.every((e: { fallbackConfirmed?: boolean }) => e.fallbackConfirmed === true)).toBe(
      true,
    );
  });

  it('fe-46 — omits fallbackConfirmed when requestStartGeneration has no payload', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    seedBook(store, 'b1', [ch(1, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    const calls = enqueueCalls();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const body = JSON.parse(calls[calls.length - 1][1].body);
    expect(body.entries[0].fallbackConfirmed).toBeUndefined();
  });

  it('fe-46 — an already-queued chapter is left unstamped even on a proceed-anyway trigger', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    store.dispatch(
      queueSlice.actions.setSnapshot({
        entries: [
          {
            id: 'existing-b1-1',
            bookId: 'b1',
            chapterId: 1,
            scope: 'this',
            status: 'queued',
            order: 0,
            addedAt: '2026-01-01T00:00:00Z',
          },
        ],
        paused: false,
      }),
    );
    holdChapterRows(store, 'b1');
    store.dispatch(
      chaptersSlice.actions.setChapters([ch(1, { state: 'queued' }), ch(2, { state: 'queued' })]),
    );
    store.dispatch(uiSlice.actions.requestStartGeneration({ fallbackConfirmed: true }));
    await Promise.resolve();
    const lastBody = enqueueCalls()
      .map((c) => JSON.parse(c[1].body))
      .pop();
    /* Only chapter 2 is fresh — chapter 1 is already queued and stays untouched. */
    expect(lastBody.entries).toHaveLength(1);
    expect(lastBody.entries[0].chapterId).toBe(2);
    expect(lastBody.entries[0].fallbackConfirmed).toBe(true);
  });
});

/* Explicit-start enqueue gate (plan 137 — "opening a book auto-starts generation"
   fix). A book only enters the queue on the explicit `requestStartGeneration`
   intent (the "Approve cast & start generating" click). Walking the real
   post-analysis stage flow (analysing → confirm → ready/manuscript →
   ready/generate) proves the queue stays empty until that explicit click — and
   that merely reaching the Generate view never enqueues. */
describe('generationStreamMiddleware — explicit-start enqueue gate', () => {
  /* Mirror the route's onComplete: land the analysis (chapters seeded while the
     stage is still 'analysing'), then flip the stage to 'confirm'. */
  function seedAnalysed(
    store: ReturnType<typeof makeStore>['store'],
    bookId: string,
    chapters: Chapter[],
  ) {
    store.dispatch(uiSlice.actions.startNewBook());
    store.dispatch(uiSlice.actions.manuscriptUploaded({ bookId, manuscriptId: null }));
    store.dispatch(queueSlice.actions.setSnapshot({ entries: [], paused: false }));
    store.dispatch(
      chaptersSlice.actions.hydrateFromAnalysis({ bookId, chapters, sentences: [] } as never),
    );
    store.dispatch(
      manuscriptActions.hydrateFromAnalysis({ bookId, chapters, sentences: [] } as never),
    );
    store.dispatch(uiSlice.actions.analysisComplete({ bookId }));
  }

  it('does NOT enqueue when analysis completes (stage analysing → confirm)', async () => {
    const { store } = makeStore();
    seedAnalysed(store, 'b1', [ch(1, { state: 'queued' }), ch(2, { state: 'queued' })]);
    await Promise.resolve();
    expect(enqueueCalls()).toHaveLength(0);
  });

  it('does NOT enqueue on cast confirmation (stage ready/cast landing)', async () => {
    const { store } = makeStore();
    seedAnalysed(store, 'b1', [ch(1, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.confirmCast());
    await Promise.resolve();
    expect(store.getState().ui.stage).toMatchObject({ kind: 'ready', view: 'cast' });
    expect(enqueueCalls()).toHaveLength(0);
  });

  it('does NOT enqueue merely by reaching the Generate view (changeView without explicit start)', async () => {
    const { store } = makeStore();
    seedAnalysed(store, 'b1', [ch(1, { state: 'queued' }), ch(2, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.confirmCast());
    store.dispatch(uiSlice.actions.changeView('generate'));
    await Promise.resolve();
    expect(store.getState().ui.stage).toMatchObject({ kind: 'ready', view: 'generate' });
    expect(enqueueCalls()).toHaveLength(0);
  });

  it('DOES enqueue once the user explicitly starts generating (requestStartGeneration)', async () => {
    const { store } = makeStore();
    seedAnalysed(store, 'b1', [ch(1, { state: 'queued' }), ch(2, { state: 'queued' })]);
    store.dispatch(uiSlice.actions.confirmCast());
    store.dispatch(uiSlice.actions.changeView('generate'));
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    const calls = enqueueCalls();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const body = JSON.parse(calls[calls.length - 1][1].body);
    expect(body.entries.map((e: { chapterId: number }) => e.chapterId).sort()).toEqual([1, 2]);
  });
});

/* Regression (plan 137): re-opening a book that was mid-generation must NEVER
   re-enqueue its chapters. The reopen path that used to silently restart
   generation is openBook(status:'generating') → Layout per-book hydration
   (hydrateFromBookState seeds every non-completed chapter as 'queued') → the
   stage settles on the Generate view. None of those passive steps may enqueue —
   only an explicit requestStartGeneration may. */
describe('generationStreamMiddleware — reopen never re-enqueues (plan 137)', () => {
  /* The real Layout hydration reducer: completed slugs → 'done', everything
     else → 'queued'. This is the exact shape that used to trip the old gate. */
  function hydrateReopen(store: ReturnType<typeof makeStore>['store'], bookId: string) {
    store.dispatch(queueSlice.actions.setSnapshot({ entries: [], paused: false }));
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId,
        chapters: [
          { id: 1, slug: 'ch-1', title: 'Chapter 1' },
          { id: 2, slug: 'ch-2', title: 'Chapter 2' },
          { id: 3, slug: 'ch-3', title: 'Chapter 3' },
        ],
        completedSlugs: ['ch-1'],
        characters: [{ id: 'narrator' }],
      } as never),
    );
  }

  it('does NOT enqueue when re-opening a generating book and hydrating from disk', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    hydrateReopen(store, 'b1');
    await Promise.resolve();
    /* ch-2 + ch-3 were seeded 'queued' by hydration, but no explicit start fired. */
    expect(store.getState().chapters.chapters.filter((c) => c.state === 'queued')).toHaveLength(2);
    expect(store.getState().ui.stage).toMatchObject({ kind: 'ready', view: 'generate' });
    expect(enqueueCalls()).toHaveLength(0);
  });

  it('still does NOT enqueue after a subsequent Generate-tab click (changeView)', async () => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    hydrateReopen(store, 'b1');
    store.dispatch(uiSlice.actions.changeView('cast'));
    store.dispatch(uiSlice.actions.changeView('generate'));
    await Promise.resolve();
    expect(enqueueCalls()).toHaveLength(0);
  });
});

describe('generationStreamMiddleware — halt + preview gate', () => {
  it('requestStreamHalt pauses every open book on the server and tears all streams down', () => {
    const { store, getRunner } = makeStore();
    /* Directly open two cross-book streams via the runner (the dispatcher's
       job in production; here we just need open streams to halt). */
    getRunner().open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    getRunner().open('b2', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    expect(getRunner().openBookCount()).toBe(2);

    store.dispatch(chaptersSlice.actions.requestStreamHalt());

    expect(pauseGenerationMock).toHaveBeenCalledTimes(2);
    expect(cancelMock).toHaveBeenCalledTimes(2);
    expect(getRunner().openBookCount()).toBe(0);
  });

});

describe('plan 286 — previewChapterComplete', () => {
  const F = '000000000000001-a';
  const PREVIEW = { bookId: 'b1', characterId: 'marlow', previewChapterId: 3, remainingChapterIds: [4], reason: 'voice', note: '' };
  function seedPreview(store: ReturnType<typeof makeStore>['store']) {
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(3, { state: 'done', duration: '05:00' })]));
    store.dispatch(castSlice.actions.hydrateCharacters([{ id: 'marlow', name: 'Marlow' } as never]));
    store.dispatch(uiSlice.actions.setPreviewRegen(PREVIEW as never));
  }
  const recorded = (id = 'revision:3:1700') => ({ bookId: 'b1', fileId: F, rev: 1, pending: [{ id, chapterId: 3, characterId: 'marlow', segments: [], origin: 'server' }], dismissed: [], acceptedSelections: {}, timeline: {}, drift: [] });
  const empty = () => ({ bookId: 'b1', fileId: F, rev: 1, pending: [], dismissed: [], acceptedSelections: {}, timeline: {}, drift: [] });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const toasts = (store: ReturnType<typeof makeStore>['store']) => store.getState().notifications.toasts.map((t) => t.message);
  beforeEach(() => { pollRevisionsMock.mockReset(); getChapterAudioPreviousMock.mockReset(); });
  afterEach(() => vi.useRealTimers());

  it('active book + recorded entry → refetch, then open that server entry', async () => {
    const { store } = makeStore(); seedPreview(store);
    pollRevisionsMock.mockResolvedValueOnce(recorded());
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'revision:3:1700', chapterId: 3 }));
    expect(getChapterAudioPreviousMock).not.toHaveBeenCalled();
  });
  it('a completion on the book while an arrival arm is pending opens it once (one refetch)', async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' })); // arrival arms; the preview has not finished
    pollRevisionsMock.mockResolvedValue(recorded());
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'revision:3:1700', chapterId: 3 }));
    await tick();
    expect(pollRevisionsMock).toHaveBeenCalledTimes(1);
  });
  it("'failed' (preserved, unrecorded) → no refetch; previous metadata decides the stub", async () => {
    const { store } = makeStore(); seedPreview(store);
    getChapterAudioPreviousMock.mockResolvedValueOnce({ url: 'blob:a', durationSec: 1, peaks: [], sampleRate: 1, segments: [] });
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'failed' }));
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
    expect(pollRevisionsMock).not.toHaveBeenCalled();
    expect(store.getState().ui.previewRegen?.stub).toMatchObject({ chapterId: 3, hasPreviousAudio: true, playable: true });
  });
  it("'none' (a first render) → no refetch, a stub with no kept take", async () => {
    const { store } = makeStore(); seedPreview(store);
    getChapterAudioPreviousMock.mockResolvedValueOnce(null);
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
    expect(pollRevisionsMock).not.toHaveBeenCalled();
    expect(store.getState().ui.previewRegen?.stub?.hasPreviousAudio).toBe(false);
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
  });
  it("OD29 — 'recorded' on its own book, but the refetch finds no entry → dropped as resolved elsewhere, never a stub", async () => {
    const { store } = makeStore(); seedPreview(store);
    pollRevisionsMock.mockResolvedValueOnce(empty());
    getChapterAudioPreviousMock.mockResolvedValue(null); // a stub, if one were (wrongly) built, would open cleanly
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    await vi.waitFor(() => expect(store.getState().ui.previewRegen).toBeNull());
    expect(store.getState().ui.openRevision).toBeNull();
    expect(getChapterAudioPreviousMock).not.toHaveBeenCalled();
    expect(toasts(store)).toEqual(['This preview was resolved elsewhere']);
  });
  it('a failed refetch does not open a stub straight away; the retry succeeding opens the entry', async () => {
    vi.useFakeTimers();
    const { store } = makeStore(); seedPreview(store);
    pollRevisionsMock.mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce(recorded());
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().ui.openRevision).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'revision:3:1700', chapterId: 3 }));
  });
  it('a doubly-failed refetch still opens the stub', async () => {
    vi.useFakeTimers();
    const { store } = makeStore(); seedPreview(store);
    pollRevisionsMock.mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('y'));
    getChapterAudioPreviousMock.mockResolvedValueOnce(null);
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().ui.openRevision).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
    expect(store.getState().revisions.pending).toEqual([]);
  });
  it('a previous-metadata GET that throws → stub with hasPreviousAudio:false', async () => {
    const { store } = makeStore(); seedPreview(store);
    getChapterAudioPreviousMock.mockRejectedValueOnce(new Error('500'));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'failed' }));
    await vi.waitFor(() => expect(store.getState().ui.previewRegen?.stub?.hasPreviousAudio).toBe(false));
  });
  it('a non-active book → "Preview ready in ‹title›" toast and nothing opens', async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(librarySlice.actions.hydrate({ authors: [{ name: 'A', series: [{ name: 'S', books: [{ bookId: 'other', title: 'Other Book' }] }] }] } as never));
    store.dispatch(previewChapterComplete({ bookId: 'other', chapterId: 3, reviewOutcome: 'recorded' }));
    expect(toasts(store)).toEqual(['Preview ready in Other Book']);
    expect(store.getState().ui.openRevision).toBeNull();
    expect(pollRevisionsMock).not.toHaveBeenCalled();
  });
  it('OD27 — a non-active completion marks the matching preview finished', async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: false });
    expect(store.getState().ui.openRevision).toBeNull();
  });
  it('OD28 — an active completion marks the preview finished too, so after a close the next arrival re-opens it', async () => {
    const { store } = makeStore(); seedPreview(store);
    getChapterAudioPreviousMock.mockResolvedValue(null);
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
    store.dispatch(uiSlice.actions.setOpenRevision(null)); // the player's close
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' })); // arrival
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
    expect(getChapterAudioPreviousMock).toHaveBeenCalledTimes(2);
  });
  it("OD27 — arriving back at the preview book re-opens a first render ('none') as a stub — never dropped", async () => {
    const { store } = makeStore(); seedPreview(store); // chapters.currentBookId is already 'b1'
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    getChapterAudioPreviousMock.mockResolvedValueOnce(null);
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' })); // arrival
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
    expect(store.getState().ui.previewRegen?.stub).toMatchObject({ chapterId: 3, hasPreviousAudio: false });
  });
  it('OD27 — arriving back opens the recorded server entry when there is one', async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    expect(pollRevisionsMock).not.toHaveBeenCalled(); // not on completion elsewhere
    pollRevisionsMock.mockResolvedValueOnce(recorded());
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'revision:3:1700', chapterId: 3 }));
  });
  it("OD29 — arriving back after a 'recorded' completion elsewhere, with no entry now, drops the preview with one notice", async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    pollRevisionsMock.mockResolvedValueOnce(empty());
    getChapterAudioPreviousMock.mockResolvedValue(null); // a stub, if one were (wrongly) built, would open cleanly
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    await vi.waitFor(() => expect(store.getState().ui.previewRegen).toBeNull());
    expect(store.getState().ui.openRevision).toBeNull();
    expect(getChapterAudioPreviousMock).not.toHaveBeenCalled();
    expect(toasts(store).filter((m) => m === 'This preview was resolved elsewhere')).toHaveLength(1);
  });
  /* #5396 — a live `chapter_complete` carries the recorded entry's id; the preview keeps it as its own. */
  describe('#5396 — a recorded chapter_complete names the preview\'s own entry', () => {
    const OWN = 'revision:3:1700';
    const OLDER = 'revision:3:1500';
    const SERVER = (id: string) => ({ kind: 'server', revisionId: id, chapterId: 3 });
    function endRecorded(getRunner: () => StreamRunner, frame: Record<string, unknown> = { reviewOutcome: 'recorded', revisionId: OWN }) {
      getRunner().open('b1', 'kokoro-v1', { chapterIds: [3], force: true }, { chapterId: 3, review: { characterId: 'marlow' } as never });
      const onTick = (streamGenerationMock.mock.calls.at(-1)![0] as { onTick: (ev: unknown) => void }).onTick;
      onTick({ type: 'chapter_complete', chapterId: 3, reviewChapter: true, progress: 1, ...frame });
    }
    const swapped = (rev: number, ...ids: string[]) => ({ ...empty(), rev, pending: ids.map((id) => ({ ...recorded(id).pending[0], origin: 'server' as const })) });
    it('(a) the frame\'s revisionId is stored as the owed entry, with no detailsPending', async () => {
      const { store, getRunner } = makeStore(); seedPreview(store);
      pollRevisionsMock.mockResolvedValue(recorded(OWN));
      endRecorded(getRunner);
      expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'recorded', stubFallback: true, owedEntryId: OWN });
    });
    it("a 'none' frame with no id stores no owed entry", async () => {
      const { store, getRunner } = makeStore(); seedPreview(store);
      getChapterAudioPreviousMock.mockResolvedValue(null);
      endRecorded(getRunner, { reviewOutcome: 'none' });
      expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
    });
    it('(b) an older entry open in the player swapped for the preview\'s own keeps the preview, no toast', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      store.dispatch(revisionsSlice.actions.applyPoll({ ...recorded(OLDER), rev: 1 } as never));
      store.dispatch(uiSlice.actions.setOpenRevision(SERVER(OLDER) as never));
      pollRevisionsMock.mockResolvedValue(swapped(2, OWN));
      endRecorded(getRunner);
      store.dispatch(revisionsSlice.actions.applyPoll(swapped(2, OWN)));
      await tick();
      expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4] });
      expect(toasts(store)).not.toContain('This preview was resolved elsewhere');
    });
    it('(c) the preview\'s own entry leaving the cache while open drops the preview with one toast', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      store.dispatch(revisionsSlice.actions.applyPoll({ ...recorded(OWN), rev: 1 } as never));
      pollRevisionsMock.mockResolvedValue(recorded(OWN));
      endRecorded(getRunner);
      store.dispatch(uiSlice.actions.setOpenRevision(SERVER(OWN) as never));
      store.dispatch(revisionsSlice.actions.applyPoll(swapped(3)));
      await vi.waitFor(() => expect(store.getState().ui.previewRegen).toBeNull());
      expect(toasts(store).filter((m) => m === 'This preview was resolved elsewhere')).toHaveLength(1);
    });
    it('(d) OD23 kept: a doubly-failed refetch still opens the stub', async () => {
      vi.useFakeTimers();
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      pollRevisionsMock.mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('y'));
      getChapterAudioPreviousMock.mockResolvedValueOnce(null);
      endRecorded(getRunner);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
    });
  });
  /* #5034 — the real runner ends the preview chapter on a take_details_pending frame. The server
     names the owed entry on it (`revisionId`) and sends it after the record step failed, so the entry
     may already exist (a replay or the commit recorded it before the frame) or may never be written.
     The preview waits for exactly that entry (ruling (b), owner decision 2026-12-06). */
  describe('#5034 — the preview chapter ends take_details_pending', () => {
    const OWED = 'revision:3:1700';
    const flag = (store: ReturnType<typeof makeStore>['store']) => store.getState().ui.previewRegen?.completed?.detailsPending;
    function endPending(store: ReturnType<typeof makeStore>['store'], getRunner: () => StreamRunner, revisionId: string | null = OWED) {
      getRunner().open('b1', 'kokoro-v1', { chapterIds: [3], force: true }, { chapterId: 3, review: { characterId: 'marlow' } as never });
      const onTick = (streamGenerationMock.mock.calls.at(-1)![0] as { onTick: (ev: unknown) => void }).onTick;
      onTick({ type: 'chapter_failed', chapterId: 3, errorReason: 'saved; details pending', errorCode: 'unknown', code: 'take_details_pending', ...(revisionId ? { revisionId } : {}) });
      void store;
    }
    const enqueuedChapterIds = () =>
      fetchMock.mock.calls.flatMap((c) => (JSON.parse((c[1] as { body?: string }).body ?? '{"entries":[]}').entries ?? []) as Array<{ chapterId: number }>).map((e) => e.chapterId);
    it('the frame\'s revisionId is stored as the owed entry', async () => {
      const { store, getRunner } = makeStore(); seedPreview(store);
      pollRevisionsMock.mockResolvedValue(empty());
      endPending(store, getRunner);
      expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: undefined, stubFallback: true, detailsPending: true, owedEntryId: OWED });
    });
    it('an empty refetch keeps the preview: no drop, no "resolved elsewhere" toast, no player', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      pollRevisionsMock.mockResolvedValue(empty());
      getChapterAudioPreviousMock.mockResolvedValue(null);
      endPending(store, getRunner);
      await vi.waitFor(() => expect(pollRevisionsMock).toHaveBeenCalledTimes(1));
      await tick();
      expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4] });
      expect(flag(store)).toBe(true);
      expect(store.getState().ui.openRevision).toBeNull();
      expect(toasts(store)).not.toContain('This preview was resolved elsewhere');
    });
    it('a frame with no revisionId (an older server) keeps the preview and never adopts an entry for the chapter', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      pollRevisionsMock.mockResolvedValue({ ...recorded('revision:3:1500'), rev: 2 });
      endPending(store, getRunner, null);
      await vi.waitFor(() => expect(pollRevisionsMock).toHaveBeenCalledTimes(1));
      await tick();
      expect(store.getState().ui.openRevision).toBeNull();
      expect(flag(store)).toBe(true);
      expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4] });
    });
    it("a frame that owes no entry (reviewOutcome 'none', no revisionId) ends like a first render: the stub opens, no refetch, no waiting", async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      getChapterAudioPreviousMock.mockResolvedValueOnce(null);
      getRunner().open('b1', 'kokoro-v1', { chapterIds: [3], force: true }, { chapterId: 3, review: { characterId: 'marlow' } as never });
      const onTick = (streamGenerationMock.mock.calls.at(-1)![0] as { onTick: (ev: unknown) => void }).onTick;
      onTick({ type: 'chapter_failed', chapterId: 3, errorReason: 'saved; details pending', errorCode: 'unknown', code: 'take_details_pending', reviewOutcome: 'none' });
      await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
      expect(pollRevisionsMock).not.toHaveBeenCalled();
      expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
      expect(flag(store)).toBeUndefined();
    });
    it('a frame that names an owed entry still waits for it, even if it also said none', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      pollRevisionsMock.mockResolvedValue(empty());
      getRunner().open('b1', 'kokoro-v1', { chapterIds: [3], force: true }, { chapterId: 3, review: { characterId: 'marlow' } as never });
      const onTick = (streamGenerationMock.mock.calls.at(-1)![0] as { onTick: (ev: unknown) => void }).onTick;
      onTick({ type: 'chapter_failed', chapterId: 3, errorReason: 'saved; details pending', errorCode: 'unknown', code: 'take_details_pending', revisionId: OWED, reviewOutcome: 'none' });
      await vi.waitFor(() => expect(pollRevisionsMock).toHaveBeenCalledTimes(1));
      await tick();
      expect(store.getState().ui.openRevision).toBeNull();
      expect(store.getState().ui.previewRegen?.completed).toMatchObject({ detailsPending: true, owedEntryId: OWED });
    });
    it('a later arrival finds the entry once replay recorded it, and opens it', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      pollRevisionsMock.mockResolvedValueOnce(empty());
      endPending(store, getRunner);
      await vi.waitFor(() => expect(pollRevisionsMock).toHaveBeenCalledTimes(1));
      await tick();
      store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
      pollRevisionsMock.mockResolvedValueOnce(recorded());
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
      await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: OWED, chapterId: 3 }));
      expect(flag(store)).toBeUndefined();
    });
    it('(a, on book) the owed entry recorded BEFORE the frame: the preview opens exactly it and Approve fans the rest out', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      store.dispatch(revisionsSlice.actions.applyPoll({ ...recorded(), rev: 3 } as never)); // the replay recorded it before the frame
      pollRevisionsMock.mockResolvedValue({ ...recorded(), rev: 4 });
      endPending(store, getRunner);
      await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: OWED, chapterId: 3 }));
      expect(flag(store)).toBeUndefined();
      const preview = store.getState().ui.previewRegen!;
      expect(preview).toMatchObject({ bookId: 'b1', previewChapterId: 3, remainingChapterIds: [4] });
      await store.dispatch(approvePreviewSideEffects(preview) as never);
      expect(enqueuedChapterIds()).toEqual([4]);
    });
    it('(a, off book) the owed entry recorded BEFORE the frame: arriving back opens exactly it and Approve fans the rest out', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
      endPending(store, getRunner);
      expect(pollRevisionsMock).not.toHaveBeenCalled(); // nothing is read at the frame
      expect(flag(store)).toBe(true);
      pollRevisionsMock.mockResolvedValue({ ...recorded(), rev: 4 });
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
      await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: OWED, chapterId: 3 }));
      expect(flag(store)).toBeUndefined();
      await store.dispatch(approvePreviewSideEffects(store.getState().ui.previewRegen!) as never);
      expect(enqueuedChapterIds()).toEqual([4]);
    });
    it('(b) an OLDER undecided entry for the chapter is not adopted: the preview is kept, nothing opens, the flag stays', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      store.dispatch(revisionsSlice.actions.applyPoll({ ...recorded('revision:3:1500'), rev: 3 } as never)); // an earlier preview closed undecided
      pollRevisionsMock.mockResolvedValue({ ...recorded('revision:3:1500'), rev: 4 });
      endPending(store, getRunner);
      await vi.waitFor(() => expect(pollRevisionsMock).toHaveBeenCalledTimes(1));
      await tick();
      expect(flag(store)).toBe(true);
      expect(store.getState().ui.openRevision).toBeNull();
      store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
      await vi.waitFor(() => expect(pollRevisionsMock).toHaveBeenCalledTimes(2));
      await tick();
      expect(store.getState().ui.openRevision).toBeNull();
      expect(store.getState().ui.previewRegen).toMatchObject({ previewChapterId: 3, remainingChapterIds: [4] });
      expect(toasts(store)).not.toContain('This preview was resolved elsewhere');
    });
    it('(c) the owed entry seen then resolved elsewhere: OD29 drops the preview with one notice', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      pollRevisionsMock.mockResolvedValueOnce(empty());
      endPending(store, getRunner);
      await vi.waitFor(() => expect(pollRevisionsMock).toHaveBeenCalledTimes(1));
      await tick();
      expect(flag(store)).toBe(true);
      /* Layout's 30 s poll brings the replayed entry in: exactly the owed id clears the flag. */
      store.dispatch(revisionsSlice.actions.applyPoll({ ...recorded(), rev: 5 } as never));
      expect(flag(store)).toBeUndefined();
      store.dispatch(revisionsSlice.actions.applyPoll({ ...empty(), rev: 6 })); // resolved elsewhere
      store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
      pollRevisionsMock.mockResolvedValueOnce({ ...empty(), rev: 7 });
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
      await vi.waitFor(() => expect(store.getState().ui.previewRegen).toBeNull());
      expect(toasts(store).filter((m) => m === 'This preview was resolved elsewhere')).toHaveLength(1);
    });
    it('(c, off book, entry present at the frame) seen then resolved elsewhere still drops: no frame-time snapshot poisons it', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
      endPending(store, getRunner);
      pollRevisionsMock.mockResolvedValueOnce({ ...recorded(), rev: 3 });
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
      await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: OWED, chapterId: 3 }));
      /* Another tab accepts it: the poll empties, the player closes, the preview is resolved. */
      store.dispatch(revisionsSlice.actions.applyPoll({ ...empty(), rev: 6 }));
      expect(store.getState().ui.openRevision).toBeNull();
      expect(store.getState().ui.previewRegen).toBeNull();
      expect(toasts(store)).toContain('This preview was resolved elsewhere');
    });
    it('a later entry (a splice\'s) after the owed one was resolved is never adopted by the stale preview', async () => {
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      store.dispatch(revisionsSlice.actions.applyPoll({ ...recorded(), rev: 3 } as never));
      pollRevisionsMock.mockResolvedValue({ ...recorded(), rev: 4 });
      endPending(store, getRunner);
      await vi.waitFor(() => expect(store.getState().ui.openRevision).not.toBeNull());
      store.dispatch(revisionsSlice.actions.applyPoll({ ...recorded('revision:3:1900'), rev: 7 } as never)); // resolved elsewhere, then a later entry
      expect(store.getState().ui.previewRegen).toBeNull(); // the own entry vanished: the preview does not adopt the later one
      expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'revision:3:1900', chapterId: 3 }); // #5396 part 2: the player follows the survivor
    });
    it('(d) a refetch that fails twice keeps the preview waiting: no stub opens', async () => {
      vi.useFakeTimers();
      const { store, getRunner } = makeStore(); seedPreview(store);
      pollRevisionsMock.mockRejectedValue(new Error('x'));
      getChapterAudioPreviousMock.mockResolvedValue({ url: 'blob:a', durationSec: 1, peaks: [], sampleRate: 1, segments: [] });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      endPending(store, getRunner);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);
      warn.mockRestore();
      expect(pollRevisionsMock).toHaveBeenCalledTimes(2);
      expect(store.getState().ui.openRevision).toBeNull();
      expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
      expect(flag(store)).toBe(true);
    });
    it('(d, seen) a return visit whose refetch fails twice after the owed entry was seen opens no stub (#5399)', async () => {
      vi.useFakeTimers();
      const { store, getRunner } = makeStore({ watcher: true }); seedPreview(store);
      pollRevisionsMock.mockResolvedValueOnce(empty());
      endPending(store, getRunner);
      await vi.advanceTimersByTimeAsync(0);
      expect(flag(store)).toBe(true);
      /* Layout's poll brings the owed entry in: exactly the owed id clears the flag, keeps owedEntryId. */
      store.dispatch(revisionsSlice.actions.applyPoll({ ...recorded(), rev: 5 } as never));
      expect(flag(store)).toBeUndefined();
      /* The entry then leaves the cache (an empty poll), so the return visit must refetch it. */
      store.dispatch(revisionsSlice.actions.applyPoll({ ...empty(), rev: 6 }));
      store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
      pollRevisionsMock.mockReset();
      pollRevisionsMock.mockRejectedValue(new Error('x'));
      getChapterAudioPreviousMock.mockResolvedValue({ url: 'blob:a', durationSec: 1, peaks: [], sampleRate: 1, segments: [] });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);
      const warned = warn.mock.calls.some((c) => String(c[0]).includes('could not confirm the recorded take'));
      warn.mockRestore();
      expect(pollRevisionsMock).toHaveBeenCalledTimes(2);
      expect(store.getState().ui.openRevision).toBeNull();
      expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
      expect(store.getState().ui.previewRegen?.completed?.owedEntryId).toBe(OWED);
      expect(store.getState().ui.previewRegen?.remainingChapterIds).toEqual([4]);
      expect(warned).toBe(true);
      expect(toasts(store)).not.toContain('This preview was resolved elsewhere');
    });
    it('an off-book completion shows no "Preview ready" toast, since nothing will open', async () => {
      const { store, getRunner } = makeStore(); seedPreview(store);
      store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
      endPending(store, getRunner);
      await tick();
      expect(toasts(store).filter((m) => m.startsWith('Preview ready'))).toEqual([]);
      expect(flag(store)).toBe(true);
    });
  });
  it('OD28/OD29 — leaving the book while the arrival refetch is in flight leaves the preview re-openable', async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    let release!: (v: unknown) => void;
    pollRevisionsMock.mockReturnValueOnce(new Promise((r) => (release = r)));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' })); // arrival: the refetch starts
    await vi.waitFor(() => expect(pollRevisionsMock).toHaveBeenCalledTimes(1));
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' })); // leave before it lands
    release(empty());
    await tick();
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'recorded', stubFallback: false });
    expect(toasts(store)).not.toContain('This preview was resolved elsewhere');
  });
  it("OD27 — the re-open waits for the arriving book's chapters", async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    holdChapterRows(store, 'b2');
    store.dispatch(chaptersSlice.actions.setChapters([ch(9, { state: 'done', duration: '01:00' })])); // b2's chapters
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    getChapterAudioPreviousMock.mockResolvedValue(null);
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' })); // arrival; chapters still b2's
    await tick();
    expect(store.getState().ui.openRevision).toBeNull();
    /* b1's hydrate lands: rows first, then the book id the gate keys on (the
       real per-book hydrate sets both in one action). */
    store.dispatch(chaptersSlice.actions.setChapters([ch(3, { state: 'done', duration: '05:00' })]));
    holdChapterRows(store, 'b1');
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
  });
  it("A8 — an active completion waits for its own book's chapters (chapter ids repeat across books)", async () => {
    const { store } = makeStore(); seedPreview(store); // active b1
    holdChapterRows(store, 'b2');
    store.dispatch(chaptersSlice.actions.setChapters([ch(3, { state: 'done', duration: '09:00' })])); // ANOTHER book's chapter 3
    getChapterAudioPreviousMock.mockResolvedValue(null);
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    await tick();
    expect(store.getState().ui.openRevision).toBeNull();
    expect(getChapterAudioPreviousMock).not.toHaveBeenCalled();
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
    store.dispatch(chaptersSlice.actions.setChapters([ch(3, { state: 'done', duration: '05:00' })]));
    holdChapterRows(store, 'b1');
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
    expect(getChapterAudioPreviousMock).toHaveBeenCalledWith({ bookId: 'b1', chapterId: 3, duration: '05:00' });
  });
  it('OD27 — no re-open on arrival without a finished preview', async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' })); // no completion happened
    await tick();
    expect(store.getState().ui.openRevision).toBeNull();
    expect(getChapterAudioPreviousMock).not.toHaveBeenCalled();
    expect(pollRevisionsMock).not.toHaveBeenCalled();
  });
  it('OD28 — never opens over a player the user has open; it opens once that player closes', async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(uiSlice.actions.setOpenRevision({ kind: 'server', revisionId: 'r-x', chapterId: 5 }));
    getChapterAudioPreviousMock.mockResolvedValue(null);
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    await tick();
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r-x', chapterId: 5 });
    expect(getChapterAudioPreviousMock).not.toHaveBeenCalled();
    store.dispatch(uiSlice.actions.setOpenRevision(null)); // the user closes it
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
  });
  it('OD28 — a stub that cannot be built yet (character not loaded) leaves the preview re-openable', async () => {
    const { store } = makeStore(); seedPreview(store);
    store.dispatch(castSlice.actions.hydrateCharacters([]));
    getChapterAudioPreviousMock.mockResolvedValue(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    await vi.waitFor(() => expect(getChapterAudioPreviousMock).toHaveBeenCalled());
    await tick();
    const warned = warn.mock.calls.length; // read before mockRestore, which clears mock.calls in vitest 5
    warn.mockRestore();
    expect(warned).toBeGreaterThan(0);
    expect(store.getState().ui.openRevision).toBeNull();
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
    store.dispatch(castSlice.actions.hydrateCharacters([{ id: 'marlow', name: 'Marlow' } as never]));
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
  });
  it('the stub never enters the revisions cache and survives a poll', async () => {
    const { store } = makeStore(); seedPreview(store);
    getChapterAudioPreviousMock.mockResolvedValueOnce(null);
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
    /* Asserted BEFORE the poll: a stub dispatched into the cache (mutation 4)
       would be wiped by the rev-9 poll's adoption below, masking it. */
    expect(store.getState().revisions.pending).toEqual([]);
    store.dispatch(revisionsSlice.actions.applyPoll({ ...empty(), rev: 9 }));
    expect(store.getState().revisions.pending).toEqual([]);
    expect(store.getState().ui.previewRegen?.stub).toBeDefined();
    expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' });
  });
  /* A1 (pass 4) — openPreview re-checks after its awaits. Each test holds one
     await open with a manual promise, changes the state the guard reads, then
     releases it. */
  it('A1 — a player the user opens during the refetch window is not replaced', async () => {
    const { store } = makeStore(); seedPreview(store);
    let release!: (v: unknown) => void;
    pollRevisionsMock.mockReturnValueOnce(new Promise((r) => (release = r)));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    await vi.waitFor(() => expect(pollRevisionsMock).toHaveBeenCalledTimes(1));
    store.dispatch(uiSlice.actions.setOpenRevision({ kind: 'server', revisionId: 'r-x', chapterId: 5 })); // the user opens another take
    release(recorded()); // the refetch lands WITH an entry for chapter 3
    await tick();
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r-x', chapterId: 5 });
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'recorded', stubFallback: true }); // the OD28 marker is kept
  });
  it('A1 — a player the user opens during the previous-audio GET is not replaced by the stub', async () => {
    const { store } = makeStore(); seedPreview(store);
    let release!: (v: unknown) => void;
    getChapterAudioPreviousMock.mockReturnValueOnce(new Promise((r) => (release = r)));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    await vi.waitFor(() => expect(getChapterAudioPreviousMock).toHaveBeenCalledTimes(1));
    store.dispatch(uiSlice.actions.setOpenRevision({ kind: 'server', revisionId: 'r-x', chapterId: 5 }));
    release(null);
    await tick();
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r-x', chapterId: 5 });
    expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
  });
  it('A1 — moving to book B during the GET builds no stub there; returning to the preview book re-opens it', async () => {
    const { store } = makeStore(); seedPreview(store);
    let release!: (v: unknown) => void;
    getChapterAudioPreviousMock.mockResolvedValue(null);
    getChapterAudioPreviousMock.mockReturnValueOnce(new Promise((r) => (release = r)));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    await vi.waitFor(() => expect(getChapterAudioPreviousMock).toHaveBeenCalledTimes(1));
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' })); // no player open on b2
    release(null);
    await tick();
    expect(store.getState().ui.openRevision).toBeNull();
    expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' })); // arrival: the kept marker re-opens it
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
  });
});

/* OD30 (pass 4) — INTEGRATION: the generation middleware AND the player
   watcher in one store, in production order, with a non-empty cache for the
   preview's chapter. The unit stores above install no watcher, so they cannot
   see the race between the stub and its open (watcher rule 1 dropping the
   stub, rule 2 hiding its player); this describe exists for that. */
describe('plan 286 — OD30: an existing entry for the chapter wins over the stub (generation middleware + watcher)', () => {
  const F = '000000000000001-a';
  const PREVIEW = { bookId: 'b1', characterId: 'marlow', previewChapterId: 3, remainingChapterIds: [4], reason: 'voice', note: '' };
  const cached = { bookId: 'b1', fileId: F, rev: 1, pending: [{ id: 'revision:3:1700', chapterId: 3, characterId: 'marlow', segments: [], origin: 'server' as const }], dismissed: [], acceptedSelections: {}, timeline: {}, drift: [] };
  function integratedStore() {
    const { store } = makeStore({ watcher: true });
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(3, { state: 'done', duration: '05:00' })]));
    store.dispatch(castSlice.actions.hydrateCharacters([{ id: 'marlow', name: 'Marlow' } as never]));
    store.dispatch(revisionsSlice.actions.applyPoll(cached)); // the active cache already holds an entry for chapter 3
    store.dispatch(uiSlice.actions.setPreviewRegen(PREVIEW as never));
    return store;
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const opensTheEntry = async (store: ReturnType<typeof integratedStore>, outcome: 'recorded' | 'none' | 'failed') => {
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'revision:3:1700', chapterId: 3 }));
    const pv = store.getState().ui.previewRegen;
    expect(pv).toMatchObject({ bookId: 'b1', previewChapterId: 3 }); // still the preview: the layout opens it in preview mode, so Approve runs the fan-out (Task 22)
    expect(pv?.stub).toBeUndefined();
    expect(pv?.completed).toEqual({ reviewOutcome: outcome, stubFallback: false });
    expect(store.getState().notifications.toasts).toEqual([]);
  };
  beforeEach(() => { pollRevisionsMock.mockReset(); getChapterAudioPreviousMock.mockReset(); });
  afterEach(() => vi.useRealTimers());

  it.each(['none', 'failed'] as const)("'%s' with a cached entry for the chapter opens that entry, not a stub", async (outcome) => {
    const store = integratedStore();
    getChapterAudioPreviousMock.mockResolvedValue(null);
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: outcome }));
    await opensTheEntry(store, outcome);
    expect(pollRevisionsMock).not.toHaveBeenCalled(); // OD29: no refetch for these outcomes; the CACHED entry won
  });
  it("'recorded' whose refetch fails twice, with a cached entry for the chapter, opens that entry, not a stub", async () => {
    vi.useFakeTimers();
    const store = integratedStore();
    pollRevisionsMock.mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('y'));
    getChapterAudioPreviousMock.mockResolvedValue(null);
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    await vi.advanceTimersByTimeAsync(1000);
    await opensTheEntry(store, 'recorded');
    expect(pollRevisionsMock).toHaveBeenCalledTimes(2);
  });
  it("A1 — moving to book B during the GET does not close the player the user opened on B", async () => {
    const store = integratedStore();
    let release!: (v: unknown) => void;
    getChapterAudioPreviousMock.mockReturnValueOnce(new Promise((r) => (release = r)));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    await vi.waitFor(() => expect(getChapterAudioPreviousMock).toHaveBeenCalledTimes(1));
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(revisionsSlice.actions.applyServerState({ bookId: 'b2', fileId: F, rev: 1, pending: [{ id: 'rB', chapterId: 2, characterId: 'c', segments: [] }], dismissed: [], acceptedSelections: {}, timeline: {} }));
    store.dispatch(uiSlice.actions.setOpenRevision({ kind: 'server', revisionId: 'rB', chapterId: 2 })); // B's own player, which the watcher keeps (rB is cached)
    release(null);
    await tick();
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'rB', chapterId: 2 });
    expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
  });
});

/* #3519 — every read of the chapter rows asks both records: the loaded-book pair
   names the book, and the rows are set for it (`chapters.currentBookId`). Each
   test sets the two apart. `manuscriptActions.resetForBook` moves the pair
   alone, `setCurrentBookId` the rows' record alone. */
describe('#3519 — the loaded-book pair and the chapter rows name different books', () => {
  const PREVIEW = { bookId: 'b1', characterId: 'marlow', previewChapterId: 3, remainingChapterIds: [4], reason: 'voice', note: '' };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const APART = [
    ['the pair names b2, the rows are set for b1', 'b2', 'b1'],
    ['the pair names b1, the rows are set for b2', 'b1', 'b2'],
  ] as const;
  beforeEach(() => { pollRevisionsMock.mockReset(); getChapterAudioPreviousMock.mockReset(); });
  afterEach(() => vi.useRealTimers());

  it.each(APART)('enqueue-on-work enqueues nothing when %s', async (_name, pair, rows) => {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    seedBook(store, 'b1', [ch(1, { state: 'queued' })]);
    store.dispatch(manuscriptActions.resetForBook(pair));
    store.dispatch(chaptersSlice.actions.setCurrentBookId(rows));
    store.dispatch(uiSlice.actions.requestStartGeneration());
    await Promise.resolve();
    expect(enqueueCalls()).toHaveLength(0);
  });

  function seedPreviewOnB1() {
    const { store } = makeStore();
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' }));
    seedBook(store, 'b1', [ch(3, { state: 'done', duration: '05:00' })]);
    store.dispatch(castSlice.actions.hydrateCharacters([{ id: 'marlow', name: 'Marlow' } as never]));
    store.dispatch(uiSlice.actions.setPreviewRegen(PREVIEW as never));
    return store;
  }

  it.each(APART)('the preview re-open does not fire when %s', async (_name, pair, rows) => {
    const store = seedPreviewOnB1();
    getChapterAudioPreviousMock.mockResolvedValue(null);
    store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'none' }));
    store.dispatch(manuscriptActions.resetForBook(pair));
    store.dispatch(chaptersSlice.actions.setCurrentBookId(rows));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'generating' })); // arrival
    await tick();
    expect(store.getState().ui.openRevision).toBeNull();
    expect(getChapterAudioPreviousMock).not.toHaveBeenCalled();
    holdChapterRows(store, 'b1'); // both records name the preview's book: it fires
    await vi.waitFor(() => expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' }));
  });

  it('openPreview reads no chapter row once the pair has moved to another book during its refetch', async () => {
    vi.useFakeTimers();
    const store = seedPreviewOnB1();
    pollRevisionsMock.mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('y'));
    getChapterAudioPreviousMock.mockResolvedValue(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.dispatch(previewChapterComplete({ bookId: 'b1', chapterId: 3, reviewOutcome: 'recorded' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(pollRevisionsMock).toHaveBeenCalledTimes(1);
    store.dispatch(manuscriptActions.resetForBook('b2')); // the rows stay set for b1
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(pollRevisionsMock).toHaveBeenCalledTimes(2);
    expect(getChapterAudioPreviousMock).not.toHaveBeenCalled();
    expect(store.getState().ui.openRevision).toBeNull();
    expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
    warn.mockRestore();
  });
});
