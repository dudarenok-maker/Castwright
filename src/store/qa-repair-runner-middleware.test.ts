/* Plan 179 — the background audio-QA repair runner: one repair SSE per
   chapter, toasting the stream's advisories and refreshing the Listen row on
   completion. api.streamQaRepair is mocked so no backend is needed.

   The `warning` frame is the reason this consumer exists at all: the route has
   emitted `voice_language_mismatch` since [#1889] and nothing in the frontend
   read the endpoint, so the advisory went nowhere. These cases pin the frame
   the ROUTE sends reaching a real toast — not enum membership. */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import type { QaRepairArgs, QaRepairTick } from '../lib/api';

const { streamQaRepairSpy, getChapterAudioSpy } = vi.hoisted(() => ({
  streamQaRepairSpy: vi.fn(),
  getChapterAudioSpy: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  api: { streamQaRepair: streamQaRepairSpy, getChapterAudio: getChapterAudioSpy },
}));

import { qaRepairSlice, qaRepairActions } from './qa-repair-slice';
import { chaptersSlice } from './chapters-slice';
import { notificationsSlice } from './notifications-slice';
import { qaRepairRunnerMiddleware } from './qa-repair-runner-middleware';
import { loadedPair } from './loaded-book-slice.test-helpers';
import type { Chapter } from '../lib/types';

const CHAPTERS: Chapter[] = [
  { id: 1, title: 'One', duration: '2:00', state: 'done', progress: 1, characters: { castor: 'done' }, phase: null, audioModelKey: 'kokoro-v1' },
] as Chapter[];

const WARN_MESSAGE =
  '1 designed voice(s) were cleared because they were designed for a different language ' +
  'than this book — re-design Eliza Carrick before generating.';

function makeStore(currentBookId: string | null = 'bk1') {
  /* The slices hold the book the preloaded rows are set for. */
  const pair = loadedPair({ bookId: currentBookId });
  return configureStore({
    reducer: {
      qaRepair: qaRepairSlice.reducer,
      chapters: chaptersSlice.reducer,
      notifications: notificationsSlice.reducer,
      loadedBook: () => pair,
    },
    preloadedState: {
      chapters: { ...chaptersSlice.getInitialState(), chapters: CHAPTERS, currentBookId },
    },
    middleware: (getDefault) => getDefault().concat(qaRepairRunnerMiddleware()),
  });
}

/** Wait for the async repair loop (microtask-driven) to settle. */
async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** The happy arc WITHOUT a warning frame — the negative-arm baseline. */
function cleanRun(args: QaRepairArgs) {
  args.onTick({ type: 'qa_scan', chapterId: args.chapterId, flaggedCount: 2 } as QaRepairTick);
  args.onTick({
    type: 'qa_repair_complete', chapterId: args.chapterId, dryRun: false,
    repaired: [3, 7], stillSuspect: [], durationSec: 222,
  } as QaRepairTick);
}

describe('qaRepairRunnerMiddleware', () => {
  beforeEach(() => {
    streamQaRepairSpy.mockReset();
    streamQaRepairSpy.mockImplementation(async (args: QaRepairArgs) => cleanRun(args));
    getChapterAudioSpy.mockReset().mockResolvedValue({ durationSec: 185 });
  });

  it('drives one repair stream per start action and clears the busy flag when it ends', async () => {
    const store = makeStore();
    store.dispatch(qaRepairActions.start({ bookId: 'bk1', chapterId: 1 }));
    /* Busy synchronously — the button must disable before the stream resolves. */
    expect(store.getState().qaRepair.running['bk1:1']).toBe(true);

    await flush();

    expect(streamQaRepairSpy).toHaveBeenCalledTimes(1);
    expect(streamQaRepairSpy.mock.calls[0][0]).toMatchObject({ bookId: 'bk1', chapterId: 1 });
    expect(store.getState().qaRepair.running['bk1:1']).toBeUndefined();

    /* Listen row refreshed from the completion frame. */
    const ch = store.getState().chapters.chapters.find((c) => c.id === 1)!;
    expect(ch.duration).toBe('03:42'); // 222s
    /* #5034 — an ISO stamp, like state.json's, so relativeTime and the stale compare read it. */
    expect(ch.audioRenderedAt).toEqual(
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    );

    /* Summary toast names what was actually repaired. */
    const done = store
      .getState()
      .notifications.toasts.find((t) => t.dedupeKey === 'qa-repair-bk1-1-done');
    expect(done).toMatchObject({ kind: 'info', message: 'Chapter 1: re-recorded 2 lines.' });
  });

  it('surfaces a warning frame from the repair stream as a warn toast', async () => {
    streamQaRepairSpy.mockImplementation(async (args: QaRepairArgs) => {
      args.onTick({ type: 'qa_scan', chapterId: args.chapterId, flaggedCount: 2 } as QaRepairTick);
      args.onTick({
        type: 'warning', code: 'voice_language_mismatch', message: WARN_MESSAGE,
      } as QaRepairTick);
      args.onTick({
        type: 'qa_repair_complete', chapterId: args.chapterId, dryRun: false,
        repaired: [3], stillSuspect: [], durationSec: 222,
      } as QaRepairTick);
    });
    const store = makeStore();
    store.dispatch(qaRepairActions.start({ bookId: 'bk1', chapterId: 1 }));
    await flush();

    const warned = store
      .getState()
      .notifications.toasts.filter((t) => t.dedupeKey === 'qa-repair-warning:voice_language_mismatch');
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ kind: 'warn', message: WARN_MESSAGE });
    /* Non-fatal — the repair still completed and still refreshed the row. */
    expect(store.getState().chapters.chapters.find((c) => c.id === 1)!.audioRenderedAt).toBeTruthy();
  });

  it('pushes no language-mismatch toast when the stream sends no warning frame', async () => {
    /* Negative arm — without this, an unconditional pushToast would pass the
       positive case above and still be wrong. */
    const store = makeStore();
    store.dispatch(qaRepairActions.start({ bookId: 'bk1', chapterId: 1 }));
    await flush();

    expect(store.getState().notifications.toasts.filter((t) => t.kind === 'warn')).toHaveLength(0);
  });

  /* #5034 / #4320 — a `take_details_pending` frame means the new take is live
     and only its details are owed: one neutral notice, and the row re-read. */
  const PENDING_SENTENCE =
    'The new audio is saved and playing. Its details will be written shortly.';

  it('#5034 — ends a take_details_pending repair with one neutral notice and re-reads the chapter', async () => {
    streamQaRepairSpy.mockImplementation(async (args: QaRepairArgs) => {
      args.onTick({
        type: 'chapter_failed', chapterId: args.chapterId, errorReason: PENDING_SENTENCE,
        code: 'take_details_pending',
      });
    });
    const store = makeStore();
    store.dispatch(qaRepairActions.start({ bookId: 'bk1', chapterId: 1 }));
    await flush();

    expect(store.getState().qaRepair.running['bk1:1']).toBeUndefined();
    const toasts = store.getState().notifications.toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      kind: 'info',
      message: PENDING_SENTENCE,
      dedupeKey: 'qa-repair-bk1-1-done',
    });
    expect(getChapterAudioSpy).toHaveBeenCalledWith({ bookId: 'bk1', chapterId: 1 });
    const row = store.getState().chapters.chapters.find((c) => c.id === 1)!;
    expect(row.duration).toBe('03:05');
    expect(row.audioRenderedAt).toBeTruthy();
  });

  it('reports a chapter_failed frame as an error toast and still clears the busy flag', async () => {
    streamQaRepairSpy.mockImplementation(async (args: QaRepairArgs) => {
      args.onTick({ type: 'chapter_failed', chapterId: args.chapterId, errorReason: 'boom' } as QaRepairTick);
    });
    const store = makeStore();
    store.dispatch(qaRepairActions.start({ bookId: 'bk1', chapterId: 1 }));
    await flush();

    expect(store.getState().qaRepair.running['bk1:1']).toBeUndefined();
    const done = store
      .getState()
      .notifications.toasts.find((t) => t.dedupeKey === 'qa-repair-bk1-1-done');
    expect(done).toMatchObject({ kind: 'error', message: 'Chapter 1 repair failed — boom' });
  });

  /* GATE 2 C-5 — `chapters` is keyed by bare `chapterId` alone and holds
     WHICHEVER book is currently hydrated (`currentBookId`); chapter ids
     repeat 1..N across every book. Mirrors generation-stream-runner's own
     `currentBookId` tick guard (onStreamTick). Without it, a repair that
     started on book A and finishes after the user has navigated to book B
     stamps A's repaired duration onto B's same-numbered chapter row. */
  it('[C-5] does not stamp the chapters slice when a different book is open by the time the repair completes', async () => {
    /* The slice holds book "bk2" (a different book from the one the repair
       was started on) by the time the completion frame arrives — exactly
       the "navigated away mid-repair" scenario. */
    const store = makeStore('bk2');
    store.dispatch(qaRepairActions.start({ bookId: 'bk1', chapterId: 1 }));
    await flush();

    /* The repair still finishes and clears busy + toasts normally... */
    expect(store.getState().qaRepair.running['bk1:1']).toBeUndefined();
    const done = store
      .getState()
      .notifications.toasts.find((t) => t.dedupeKey === 'qa-repair-bk1-1-done');
    expect(done).toMatchObject({ kind: 'info', message: 'Chapter 1: re-recorded 2 lines.' });
    /* ...but the AMBIENT chapters slice — now holding bk2's rows — must be
       untouched: no duration/renderedAt stamp landed on its chapter 1. */
    const ch = store.getState().chapters.chapters.find((c) => c.id === 1)!;
    expect(ch.duration).toBe('2:00');
    expect(ch.audioRenderedAt).toBeUndefined();
  });

  /* Minor (GATE 2 report-C) — no try/catch around api.streamQaRepair meant an
     unexpected throw (network error, a bad frame, a throwing onTick handler)
     rejected `runRepair` straight past the `finish` dispatch — `void`-fired
     from the middleware, so nothing ever caught it. `qaRepair.running` was
     stranded `true` forever: the row's repair button stayed disabled with no
     way back short of a reload. */
  it('[Minor] clears the busy flag and still shows an error toast when streamQaRepair throws unexpectedly', async () => {
    streamQaRepairSpy.mockImplementation(async () => {
      throw new Error('sidecar unreachable');
    });
    const store = makeStore();
    store.dispatch(qaRepairActions.start({ bookId: 'bk1', chapterId: 1 }));
    expect(store.getState().qaRepair.running['bk1:1']).toBe(true);

    await flush();

    /* THE discriminator: pre-fix this stays `true` forever — the promise
       rejection never reaches the `qaRepair/finish` dispatch. */
    expect(store.getState().qaRepair.running['bk1:1']).toBeUndefined();
    const done = store
      .getState()
      .notifications.toasts.find((t) => t.dedupeKey === 'qa-repair-bk1-1-done');
    expect(done).toMatchObject({
      kind: 'error',
      message: 'Chapter 1 repair failed — sidecar unreachable',
    });
  });
});
