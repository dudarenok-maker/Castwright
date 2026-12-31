/* Unit tests for the generation-stream runner (queue-sole concurrency).
 *
 * The runner owns the SSE handles — one per CHAPTER, keyed
 * `${bookId}::${chapterId}` — and self-drives each stream's per-tick
 * side-effects via the onTick it passes to api.streamGeneration. These tests
 * open streams, capture each onTick, feed ticks, and assert: per-stream
 * snapshot, idle teardown (per chapter), the run rollup, multi-handle
 * concurrency (including two same-book chapters), the per-CHAPTER singleton,
 * excluded-chapter counting, close-by-key leaving a sibling intact, and the
 * dispatcher-facing query methods. */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { chaptersSlice } from './chapters-slice';
import { changeLogSlice } from './change-log-slice';
import { revisionsSlice } from './revisions-slice';
import { notificationsSlice } from './notifications-slice';
import { queueSlice } from './queue-slice';
import { bookMetaSlice } from './book-meta-slice';
import { createStreamRunner, type StreamRunner } from './generation-stream-runner';
import { loadedBookSlice } from './loaded-book-slice';
import { holdChapterRows } from './loaded-book-slice.test-helpers';
import { manuscriptActions } from './manuscript-slice';
import type { Chapter, GenerationTick } from '../lib/types';

const streamGenerationMock = vi.fn();
const cancelMock = vi.fn();
const getChapterAudioMock = vi.fn();
vi.mock('../lib/api', () => ({
  api: {
    getChapterAudio: (args: unknown) => getChapterAudioMock(args),
    streamGeneration: (args: unknown) => {
      streamGenerationMock(args);
      return cancelMock;
    },
  },
}));

const emitLanguageGuardMock = vi.fn();
vi.mock('../lib/language-guard-bus', () => ({
  emitLanguageGuard: (req: unknown) => emitLanguageGuardMock(req),
}));

const retryQueueEntryMock = vi.fn();
vi.mock('./queue-thunks', () => ({
  retryQueueEntry: (id: string) => retryQueueEntryMock(id),
}));

beforeEach(() => {
  streamGenerationMock.mockClear();
  cancelMock.mockClear();
  getChapterAudioMock.mockReset().mockResolvedValue({ durationSec: 185 });
  emitLanguageGuardMock.mockReset();
  retryQueueEntryMock.mockReset().mockReturnValue({ type: 'queue/retryQueueEntry/noop' });
});

function makeStore() {
  return configureStore({
    reducer: {
      chapters: chaptersSlice.reducer,
      changeLog: changeLogSlice.reducer,
      revisions: revisionsSlice.reducer,
      notifications: notificationsSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      queue: queueSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
    },
  });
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

/* The onTick the runner passed for a given (book, chapter) stream. Matches
   on the streamGeneration args' bookId + the single chapterId the dispatcher
   passes. */
function onTickFor(bookId: string, chapterId: number): (ev: GenerationTick) => void {
  const call = streamGenerationMock.mock.calls.find((c) => {
    const a = c[0] as { bookId?: string; chapterIds?: number[] };
    return a.bookId === bookId && (a.chapterIds ?? []).includes(chapterId);
  });
  if (!call) throw new Error(`no open stream for ${bookId}::${chapterId}`);
  return (call[0] as { onTick: (ev: GenerationTick) => void }).onTick;
}

function makeRunner(): { store: ReturnType<typeof makeStore>; runner: StreamRunner } {
  const store = makeStore();
  const runner = createStreamRunner(store);
  return { store, runner };
}

describe('generation-stream-runner (queue-sole concurrency)', () => {
  it('open() seeds the per-stream snapshot (keyed by composite key) from the viewed book’s rows', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    store.dispatch(
      chaptersSlice.actions.setChapters([
        ch(1, { state: 'done', progress: 1 }),
        ch(2, { state: 'in_progress', progress: 0.4 }),
        ch(3, { state: 'queued' }),
        ch(4, { state: 'queued', excluded: true }),
      ]),
    );
    runner.open('b1', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    const snap = store.getState().chapters.activeStreams['b1::2'];
    expect(snap).toBeDefined();
    expect(snap.bookId).toBe('b1');
    expect(snap.chapterId).toBe(2);
    /* Excluded chapter 4 is not counted in total. */
    expect(snap.total).toBe(3);
    expect(snap.done).toBe(1);
    expect(snap.inProgress).toBe(1);
    expect(runner.hasOpenStreamForChapter('b1', 2)).toBe(true);
    expect(runner.hasOpenStreamForBook('b1')).toBe(true);
    expect(runner.openChapterIds()).toEqual([2]);
  });

  it('is a per-CHAPTER singleton — re-opening the SAME chapter is a no-op, but a sibling chapter opens', () => {
    const { runner } = makeRunner();
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    /* Two same-book chapters → two independent handles. */
    runner.open('b1', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    expect(streamGenerationMock).toHaveBeenCalledTimes(2);
    expect(runner.openBookCount()).toBe(2);
    expect(runner.hasOpenStreamForChapter('b1', 1)).toBe(true);
    expect(runner.hasOpenStreamForChapter('b1', 2)).toBe(true);
    /* Re-opening chapter 1 is a no-op (singleton guards the chapter). */
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    expect(streamGenerationMock).toHaveBeenCalledTimes(2);
  });

  it('two same-book chapters open two handles; closing one leaves the sibling + its snapshot intact', () => {
    const { store, runner } = makeRunner();
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    runner.open('b1', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    expect(Object.keys(store.getState().chapters.activeStreams).sort()).toEqual(['b1::1', 'b1::2']);

    /* Idle on chapter 1 closes ONLY its handle + snapshot; chapter 2 lives. */
    onTickFor('b1', 1)({ type: 'idle' } as GenerationTick);
    expect(runner.hasOpenStreamForChapter('b1', 1)).toBe(false);
    expect(runner.hasOpenStreamForChapter('b1', 2)).toBe(true);
    /* Book is still streaming (the sibling chapter). */
    expect(runner.hasOpenStreamForBook('b1')).toBe(true);
    expect(store.getState().chapters.activeStreams['b1::1']).toBeUndefined();
    expect(store.getState().chapters.activeStreams['b1::2']).toBeDefined();
  });

  it('runs independent concurrent streams for different books', () => {
    const { store, runner } = makeRunner();
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    runner.open('b2', 'kokoro-v1', { chapterIds: [5], force: true }, { chapterId: 5 });
    expect(runner.openBookCount()).toBe(2);
    expect(runner.openBookIds().sort()).toEqual(['b1', 'b2']);
    expect(Object.keys(store.getState().chapters.activeStreams).sort()).toEqual(['b1::1', 'b2::5']);

    /* Idle on b1 closes ONLY b1's stream; b2 keeps running. */
    onTickFor('b1', 1)({ type: 'idle' } as GenerationTick);
    expect(runner.hasOpenStreamForBook('b1')).toBe(false);
    expect(runner.hasOpenStreamForBook('b2')).toBe(true);
    expect(store.getState().chapters.activeStreams['b1::1']).toBeUndefined();
    expect(store.getState().chapters.activeStreams['b2::5']).toBeDefined();
  });

  it('flushes a single generation_run_complete rollup on idle close', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    store.dispatch(
      chaptersSlice.actions.setChapters([ch(1, { state: 'in_progress', progress: 0.5 })]),
    );
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    const tick = onTickFor('b1', 1);
    tick({ type: 'chapter_complete', chapterId: 1 } as GenerationTick);
    /* No per-chapter complete events; rollup only on close. */
    const before = store
      .getState()
      .changeLog.events.filter((e) => e.type === 'generation_run_complete');
    expect(before).toHaveLength(0);
    tick({ type: 'idle' } as GenerationTick);
    const after = store
      .getState()
      .changeLog.events.filter((e) => e.type === 'generation_run_complete');
    expect(after).toHaveLength(1);
  });

  it('records a chapter_failed reason; takeChapterFailure returns it ONCE then null, surviving the idle close', () => {
    const { runner } = makeRunner();
    runner.open('b1', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    const tick = onTickFor('b1', 2);
    tick({ type: 'chapter_failed', chapterId: 2, errorReason: 'sidecar 500' } as GenerationTick);
    /* The stream then idles + closes, but the failure record outlives it — the
       dispatcher reads it on the post-close reconcile. */
    tick({ type: 'idle' } as GenerationTick);
    expect(runner.hasOpenStreamForChapter('b1', 2)).toBe(false);
    expect(runner.takeChapterFailure('b1', 2)).toEqual({ reason: 'sidecar 500', errorCode: undefined });
    /* One-shot — a re-run that succeeds can't read a stale failure. */
    expect(runner.takeChapterFailure('b1', 2)).toBeNull();
  });

  it('surfaces a chapter_failed tick carrying remediation + errorCode onto the failed row (fs-19)', () => {
    /* The runner dispatches applyGenerationTick for the VIEWED book, so the
       slice carries the structured failure class + the "what to do" copy onto
       the chapter row — the failed-state box renders it under the reason. */
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    store.dispatch(
      chaptersSlice.actions.setChapters([ch(2, { state: 'in_progress', progress: 0.5 })]),
    );
    runner.open('b1', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    onTickFor('b1', 2)({
      type: 'chapter_failed',
      chapterId: 2,
      errorReason: 'The workspace volume is out of disk space — the chapter audio could not be written.',
      errorCode: 'disk-full',
      remediation: 'Free up disk space on the workspace volume, then retry the chapter.',
    } as unknown as GenerationTick);
    const row = store.getState().chapters.chapters.find((c) => c.id === 2);
    expect(row?.state).toBe('failed');
    expect(row?.generationErrorCode).toBe('disk-full');
    expect(row?.generationRemediation).toMatch(/free up disk space/i);
  });

  it('records a CROSS-BOOK chapter_failed even when the slice is on another book', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'other-book');
    runner.open('b1', 'kokoro-v1', { chapterIds: [3], force: true }, { chapterId: 3 });
    onTickFor('b1', 3)({ type: 'chapter_failed', chapterId: 3, errorReason: 'boom' } as GenerationTick);
    expect(runner.takeChapterFailure('b1', 3)).toEqual({ reason: 'boom', errorCode: undefined });
  });

  it('takeChapterFailure is null for a chapter that did not fail', () => {
    const { runner } = makeRunner();
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    expect(runner.takeChapterFailure('b1', 1)).toBeNull();
  });

  describe('a take_details_pending chapter_failed tick (#5034)', () => {
    const SENTENCE = 'The new take was saved, but its details are still being written.';
    const pending = {
      type: 'chapter_failed',
      chapterId: 3,
      errorReason: SENTENCE,
      errorCode: 'unknown',
      code: 'take_details_pending',
    } as unknown as GenerationTick;

    function openPending() {
      const { store, runner } = makeRunner();
      holdChapterRows(store, 'b1');
      store.dispatch(
        chaptersSlice.actions.setChapters([
          ch(3, { state: 'in_progress', progress: 0.5, audioRenderedAt: '2026-01-01T00:00:00.000Z' }),
          ch(4, { state: 'in_progress', progress: 0.5 }),
        ]),
      );
      runner.open('b1', 'kokoro-v1', { chapterIds: [3], force: true }, { chapterId: 3 });
      return { store, runner, tick: onTickFor('b1', 3) };
    }

    it('shows the server sentence once as a neutral notice, with no error toast', () => {
      const { store, tick } = openPending();
      tick(pending);
      tick(pending);
      const toasts = store.getState().notifications.toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0].kind).toBe('info');
      expect(toasts[0].message).toBe(SENTENCE);
      expect(toasts[0].dedupeKey).toBe('take-details-pending:b1:3');
    });

    it('records no chapter failure, while an ordinary failure of another chapter is still recorded', () => {
      const { runner, tick } = openPending();
      runner.open('b1', 'kokoro-v1', { chapterIds: [4], force: true }, { chapterId: 4 });
      tick(pending);
      onTickFor('b1', 4)({ type: 'chapter_failed', chapterId: 4, errorReason: 'boom' } as GenerationTick);
      expect(runner.takeChapterFailure('b1', 3)).toBeNull();
      expect(runner.takeChapterFailure('b1', 4)).toEqual({ reason: 'boom', errorCode: undefined });
    });

    it('appends no chapter_failed change-log event', () => {
      const { store, tick } = openPending();
      tick(pending);
      expect(store.getState().changeLog.events.filter((e) => e.type === 'chapter_failed')).toHaveLength(0);
    });

    it('re-reads the chapter audio and stamps the row', async () => {
      const { store, tick } = openPending();
      tick(pending);
      expect(getChapterAudioMock).toHaveBeenCalledWith({ bookId: 'b1', chapterId: 3 });
      const row = () => store.getState().chapters.chapters.find((c) => c.id === 3)!;
      await vi.waitFor(() => expect(row().duration).toBe('03:05'));
      expect(row().audioRenderedAt).not.toBe('2026-01-01T00:00:00.000Z');
    });

    it('counts the chapter as completed in the run roll-up, and the row is done', () => {
      const { store, tick } = openPending();
      tick(pending);
      tick(pending);
      tick({ type: 'idle' } as GenerationTick);
      const rollups = store
        .getState()
        .changeLog.events.filter((e) => e.type === 'generation_run_complete');
      expect(rollups).toHaveLength(1);
      expect(rollups[0].title).toBe('Generated 1 chapter');
      expect(rollups[0].chapterId).toBe(3);
      expect(store.getState().chapters.chapters.find((c) => c.id === 3)!.state).toBe('done');
    });
  });

  it('surfaces a `warning` tick as a toast (Qwen→Kokoro downgrade is never silent)', () => {
    /* Regression for the 2026-05-29 stale-build incident: the runner had no
       `warning` branch, so the server's downgrade advisory was dropped and a
       whole book rendered in the wrong voices unnoticed. */
    const { store, runner } = makeRunner();
    runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [1], force: true }, { chapterId: 1 });
    onTickFor('b1', 1)({
      type: 'warning',
      code: 'qwen_unavailable_kokoro_fallback',
      message: 'Qwen is unavailable, so every Qwen character will render in Kokoro …',
    } as unknown as GenerationTick);
    const toasts = store.getState().notifications.toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('warn');
    expect(toasts[0].message).toMatch(/Kokoro/);
    expect(toasts[0].dedupeKey).toBe('generation-warning:qwen_unavailable_kokoro_fallback');
  });

  it('dedupes identical `warning` ticks by code (per-chapter streams do not stack toasts)', () => {
    const { store, runner } = makeRunner();
    runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [1], force: true }, { chapterId: 1 });
    const warn = {
      type: 'warning',
      code: 'qwen_unavailable_kokoro_fallback',
      message: 'Qwen unavailable — falling back to Kokoro.',
    } as unknown as GenerationTick;
    onTickFor('b1', 1)(warn);
    onTickFor('b1', 1)(warn);
    expect(store.getState().notifications.toasts).toHaveLength(1);
  });

  it('surfaces a `chapter_awaiting_fallback_confirm` tick as a toast naming the chapter + characters', () => {
    const { store, runner } = makeRunner();
    runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [3], force: true }, { chapterId: 3 });
    onTickFor('b1', 3)({
      type: 'chapter_awaiting_fallback_confirm',
      chapterId: 3,
      queueEntryId: 'q3',
      fallbackCharacters: [
        { id: 'wren', name: 'Wren' },
        { id: 'nim', name: 'Nim' },
      ],
    } as unknown as GenerationTick);
    const toasts = store.getState().notifications.toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('warn');
    expect(toasts[0].message).toMatch(/Chapter 3/);
    expect(toasts[0].message).toMatch(/Wren, Nim/);
    expect(toasts[0].dedupeKey).toBe('fallback-confirm:q3');
  });

  it('#1263: surfaces a voice-not-designed chapter_failed tick as an immediate error toast', () => {
    /* The old chapter_awaiting_fallback_confirm park (asserted above) always
       toasted immediately; this failure class replaces that park for
       non-English books (#1263) and must not go silent while waiting for the
       3-strike breaker toast in queue-dispatcher-middleware. */
    const { store, runner } = makeRunner();
    runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [3], force: true }, { chapterId: 3 });
    onTickFor('b1', 3)({
      type: 'chapter_failed',
      chapterId: 3,
      errorReason: 'No designed Qwen voice for Bob — design it in the cast view before generating.',
      errorCode: 'voice-not-designed',
    } as unknown as GenerationTick);
    const toasts = store.getState().notifications.toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('error');
    expect(toasts[0].message).toMatch(/Chapter 3/);
    expect(toasts[0].message).toMatch(/No designed Qwen voice for Bob/);
    expect(toasts[0].dedupeKey).toBe('voice-not-designed:b1:3');
  });

  it('fs-38 Wave 3b2 T8: surfaces a cloned-voice-broken chapter_failed tick as an immediate error toast', () => {
    /* Same immediate-visibility rationale as voice-not-designed above: a
       cloned voice must never silently render as someone else, so the
       resolver's abort must reach the user right away rather than waiting on
       the streak breaker. The per-voice specifics (which voice, which
       reason) ride in errorReason from the server — assert it survives
       verbatim to the toast and onto the chapter row (generationErrorCode /
       generationRemediation / errorReason), proving the voice names aren't
       swallowed by a generic message. */
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(3)]));
    runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [3], force: true }, { chapterId: 3 });
    onTickFor('b1', 3)({
      type: 'chapter_failed',
      chapterId: 3,
      errorReason:
        "Bob's cloned voice can't be used — consent was revoked; Nia's cloned voice is missing its master sample.",
      errorCode: 'cloned-voice-broken',
      remediation: "Restore consent or re-upload the voice's sample, then retry.",
    } as unknown as GenerationTick);
    const toasts = store.getState().notifications.toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('error');
    expect(toasts[0].message).toMatch(/Chapter 3/);
    expect(toasts[0].message).toMatch(/consent was revoked/);
    expect(toasts[0].message).toMatch(/missing its master sample/);
    expect(toasts[0].dedupeKey).toBe('cloned-voice-broken:b1:3');

    const row = store.getState().chapters.chapters.find((c) => c.id === 3)!;
    expect(row.state).toBe('failed');
    expect(row.generationErrorCode).toBe('cloned-voice-broken');
    expect(row.generationRemediation).toBe(
      "Restore consent or re-upload the voice's sample, then retry.",
    );
    expect(row.errorReason).toMatch(/consent was revoked/);
  });

  it('does NOT toast an ordinary chapter_failed tick without the voice-not-designed code', () => {
    const { store, runner } = makeRunner();
    runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [3], force: true }, { chapterId: 3 });
    onTickFor('b1', 3)({
      type: 'chapter_failed',
      chapterId: 3,
      errorReason: 'sidecar 500',
    } as unknown as GenerationTick);
    expect(store.getState().notifications.toasts).toHaveLength(0);
  });

  describe('recycle-storm and vram-spill toasts (#6420)', () => {
    const failed = (errorCode: string, remediation?: string): GenerationTick =>
      ({
        type: 'chapter_failed',
        chapterId: 3,
        errorReason: 'The voice engine keeps restarting.',
        errorCode,
        ...(remediation ? { remediation } : {}),
      }) as unknown as GenerationTick;

    const openChapter3 = () => {
      const made = makeRunner();
      made.runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [3], force: true }, { chapterId: 3 });
      return made;
    };

    it.each(['recycle-storm', 'vram-spill'])('toasts a %s failure with its remediation', (code) => {
      const { store } = openChapter3();
      onTickFor('b1', 3)(failed(code, 'Restart the voice engine.'));
      const toasts = store.getState().notifications.toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({
        kind: 'error',
        message: 'Chapter 3 failed — The voice engine keeps restarting.',
        dedupeKey: `${code}:b1:3`,
        remediation: { text: 'Restart the voice engine.', errorCode: code },
      });
    });

    it('omits remediation when the tick has none', () => {
      const { store } = openChapter3();
      onTickFor('b1', 3)(failed('vram-spill'));
      expect(store.getState().notifications.toasts).toHaveLength(1);
      expect(store.getState().notifications.toasts[0].remediation).toBeUndefined();
    });

    it('does not toast another failure code that carries a remediation', () => {
      const { store } = openChapter3();
      onTickFor('b1', 3)(failed('synth-timeout', 'Retry the chapter.'));
      expect(store.getState().notifications.toasts).toHaveLength(0);
    });

    it('keeps one toast when the same tick arrives twice', () => {
      const { store } = openChapter3();
      onTickFor('b1', 3)(failed('recycle-storm', 'Restart the voice engine.'));
      onTickFor('b1', 3)(failed('recycle-storm', 'Restart the voice engine.'));
      expect(store.getState().notifications.toasts).toHaveLength(1);
    });

    it('toasts for a book whose rows are not loaded', () => {
      const { store } = openChapter3();
      holdChapterRows(store, 'other-book');
      onTickFor('b1', 3)(failed('recycle-storm', 'Restart the voice engine.'));
      expect(store.getState().notifications.toasts).toHaveLength(1);
    });
  });

  describe('the queue_paused tick (#6420)', () => {
    const pausedTick = { type: 'queue_paused', errorCode: 'recycle-storm' } as GenerationTick;

    it.each(['b1', 'other-book'])(
      'marks the queue paused and toasts why, with the rows of %s loaded',
      (loaded) => {
        const { store, runner } = makeRunner();
        holdChapterRows(store, loaded);
        runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [3], force: true }, { chapterId: 3 });
        onTickFor('b1', 3)(pausedTick);
        expect(store.getState().queue.paused).toBe(true);
        const toasts = store.getState().notifications.toasts;
        expect(toasts).toHaveLength(1);
        expect(toasts[0]).toMatchObject({
          kind: 'error',
          message:
            'Queue paused — the voice engine kept restarting while rendering a chapter. Restart the voice engine, then resume the queue.',
          dedupeKey: 'queue-paused-by-server',
        });
      },
    );
  });

  describe('replayed completions and the run summary (#6420)', () => {
    function openChapter4() {
      const { store, runner } = makeRunner();
      holdChapterRows(store, 'b1');
      store.dispatch(
        chaptersSlice.actions.setChapters([ch(3, { state: 'done', progress: 1 }), ch(4)]),
      );
      runner.open('b1', 'kokoro-v1', { chapterIds: [4] }, { chapterId: 4 });
      const tick = onTickFor('b1', 4);
      const rollups = () =>
        store.getState().changeLog.events.filter((e) => e.type === 'generation_run_complete');
      return { tick, rollups };
    }
    const resumeFrom = {
      type: 'resume_from',
      resumeFromCompletedChapterIds: [3],
    } as GenerationTick;
    const complete = (chapterId: number) =>
      ({ type: 'chapter_complete', chapterId }) as GenerationTick;
    const idle = { type: 'idle' } as GenerationTick;

    it('logs no run summary when the only completion was a replay', () => {
      const { tick, rollups } = openChapter4();
      tick(resumeFrom);
      tick(complete(3));
      tick({ type: 'chapter_failed', chapterId: 4, errorReason: 'boom' } as GenerationTick);
      tick(idle);
      expect(rollups()).toHaveLength(0);
    });

    it('names only the rendered chapter beside a replayed one', () => {
      const { tick, rollups } = openChapter4();
      tick(resumeFrom);
      tick(complete(3));
      tick(complete(4));
      tick(idle);
      expect(rollups().map((e) => [e.title, e.note])).toEqual([['Generated 1 chapter', 'Chapter 4.']]);
    });

    it('counts every completion on a stream with no resume_from', () => {
      const { tick, rollups } = openChapter4();
      tick(complete(3));
      tick(complete(4));
      tick(idle);
      expect(rollups().map((e) => [e.title, e.note])).toEqual([
        ['Generated 2 chapters', 'Chapters 3–4.'],
      ]);
    });
  });

  it('refreshes the viewed book’s snapshot from rows on a progress tick', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    store.dispatch(
      chaptersSlice.actions.setChapters([ch(1, { state: 'in_progress', progress: 0.1 }), ch(2)]),
    );
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    onTickFor(
      'b1',
      1,
    )({
      type: 'progress',
      chapterId: 1,
      progress: 0.5,
      characterId: 'narrator',
    } as GenerationTick);
    const snap = store.getState().chapters.activeStreams['b1::1'];
    expect(snap.lastTickAt).not.toBeNull();
  });

  it('cross-book stream updates its own snapshot from run aggregates without touching the viewed book’s rows', () => {
    const { store, runner } = makeRunner();
    /* Viewing b1; a stream is open for b2 (cross-book). */
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(1, { state: 'queued' })]));
    runner.open('b2', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    onTickFor(
      'b2',
      1,
    )({
      type: 'progress',
      chapterId: 1,
      progress: 0.5,
      runDone: 0,
      runTotal: 3,
      runInProgress: 1,
    } as unknown as GenerationTick);
    /* b2's snapshot picked up the run aggregates; b1's rows are untouched. */
    expect(store.getState().chapters.activeStreams['b2::1'].total).toBe(3);
    expect(store.getState().chapters.chapters[0].state).toBe('queued');
    expect(store.getState().chapters.chapters[0].progress).toBe(0);
  });

  it('closeAll tears down every stream', () => {
    const { runner } = makeRunner();
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    runner.open('b2', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    runner.closeAll();
    expect(runner.openBookCount()).toBe(0);
    expect(cancelMock).toHaveBeenCalledTimes(2);
  });

  it('surfaces a `scoring_started` tick — progress state seeded at 0, an info toast, and a change-log event', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [1], force: true }, { chapterId: 1 });
    onTickFor('b1', 1)({
      type: 'scoring_started',
      charactersOnRoster: 4,
    } as unknown as GenerationTick);

    expect(store.getState().chapters.scoringProgress['b1']).toEqual({
      charactersChecked: 0,
      charactersOnRoster: 4,
    });

    const toasts = store.getState().notifications.toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('info');
    expect(toasts[0].message).toMatch(/4 to verify/);
    expect(toasts[0].dedupeKey).toBe('voice-match-scoring:b1');

    const events = store.getState().changeLog.events.filter((e) => e.type === 'scoring_started');
    expect(events).toHaveLength(1);
  });

  it('applies a `scoring_progress` tick to the progress state without pushing an additional toast', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [1], force: true }, { chapterId: 1 });
    const tick = onTickFor('b1', 1);
    tick({ type: 'scoring_started', charactersOnRoster: 4 } as unknown as GenerationTick);
    tick({
      type: 'scoring_progress',
      charactersChecked: 2,
      charactersOnRoster: 4,
    } as unknown as GenerationTick);

    expect(store.getState().chapters.scoringProgress['b1']).toEqual({
      charactersChecked: 2,
      charactersOnRoster: 4,
    });
    /* Only the scoring_started toast — scoring_progress must not stack more. */
    expect(store.getState().notifications.toasts).toHaveLength(1);
  });

  it('surfaces a `scoring_complete` tick — clears the progress state and appends a completion change-log event', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    runner.open('b1', 'qwen3-tts-0.6b', { chapterIds: [1], force: true }, { chapterId: 1 });
    const tick = onTickFor('b1', 1);
    tick({ type: 'scoring_started', charactersOnRoster: 4 } as unknown as GenerationTick);
    tick({ type: 'scoring_complete', mismatchCount: 1 } as unknown as GenerationTick);

    expect(store.getState().chapters.scoringProgress['b1']).toBeUndefined();
    const events = store.getState().changeLog.events.filter((e) => e.type === 'scoring_complete');
    expect(events).toHaveLength(1);
  });

  it('opens the language guard once for a language-unset failure, even on a non-viewed book', () => {
    emitLanguageGuardMock.mockReturnValue(true);
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'other-book');
    runner.open('b1', 'gemini-2.5-flash', { chapterIds: [5], force: true }, { chapterId: 5, queueEntryId: 'q1' });
    onTickFor('b1', 5)({ type: 'chapter_failed', chapterId: 5, errorCode: 'language-unset', errorReason: 'x' } as GenerationTick);
    expect(emitLanguageGuardMock).toHaveBeenCalledTimes(1);
    expect(emitLanguageGuardMock.mock.calls[0][0].selector).toEqual({ bookId: 'b1' });
    expect(emitLanguageGuardMock.mock.calls[0][0].shape).toBe('sse');
    expect(runner.hasPendingLanguageGuard('b1')).toBe(true);
  });

  it('does not re-emit for a second concurrent chapter of the same book', () => {
    emitLanguageGuardMock.mockReturnValue(true);
    const { runner } = makeRunner();
    runner.open('b1', 'gemini-2.5-flash', { chapterIds: [5], force: true }, { chapterId: 5, queueEntryId: 'q1' });
    runner.open('b1', 'gemini-2.5-flash', { chapterIds: [6], force: true }, { chapterId: 6, queueEntryId: 'q2' });
    onTickFor('b1', 5)({ type: 'chapter_failed', chapterId: 5, errorCode: 'language-unset', errorReason: 'x' } as GenerationTick);
    onTickFor('b1', 6)({ type: 'chapter_failed', chapterId: 6, errorCode: 'language-unset', errorReason: 'x' } as GenerationTick);
    expect(emitLanguageGuardMock).toHaveBeenCalledTimes(1);
  });

  it('falls through to a toast and STILL marks the book pending (TTL-bounded) when emitLanguageGuard rejects (N2)', () => {
    /* emitLanguageGuard returns false both when no handler is mounted and
       when the selector matches no library book — either way the
       suppression entry must still be armed so a same-book drain is bounded
       even though no modal opened (see queue-dispatcher-middleware.ts's
       STEP 2 `continue` guard, which reads hasPendingLanguageGuard). */
    emitLanguageGuardMock.mockReturnValue(false);
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    runner.open('b1', 'gemini-2.5-flash', { chapterIds: [5], force: true }, { chapterId: 5, queueEntryId: 'q1' });
    onTickFor('b1', 5)({ type: 'chapter_failed', chapterId: 5, errorCode: 'language-unset', errorReason: 'x' } as GenerationTick);
    const toasts = store.getState().notifications.toasts;
    expect(toasts.some((t) => t.dedupeKey === 'language-unset:b1:5')).toBe(true);
    expect(runner.hasPendingLanguageGuard('b1')).toBe(true);
  });

  it('onRetry clears the pending book and retries via retryQueueEntry with the captured queueEntryId', () => {
    let capturedOnRetry: (() => void) | undefined;
    emitLanguageGuardMock.mockImplementation((req) => {
      capturedOnRetry = req.onRetry;
      return true;
    });
    const { runner } = makeRunner();
    runner.open('b1', 'gemini-2.5-flash', { chapterIds: [5], force: true }, { chapterId: 5, queueEntryId: 'q1' });
    onTickFor('b1', 5)({ type: 'chapter_failed', chapterId: 5, errorCode: 'language-unset', errorReason: 'x' } as GenerationTick);
    expect(runner.hasPendingLanguageGuard('b1')).toBe(true);
    capturedOnRetry!();
    expect(runner.hasPendingLanguageGuard('b1')).toBe(false);
    expect(retryQueueEntryMock).toHaveBeenCalledWith('q1');
  });

  it('treats a pending guard older than 2 minutes as expired, allowing a fresh emission', () => {
    vi.useFakeTimers();
    try {
      emitLanguageGuardMock.mockReturnValue(true);
      const { runner } = makeRunner();
      runner.open('b1', 'gemini-2.5-flash', { chapterIds: [5], force: true }, { chapterId: 5, queueEntryId: 'q1' });
      onTickFor('b1', 5)({ type: 'chapter_failed', chapterId: 5, errorCode: 'language-unset', errorReason: 'x' } as GenerationTick);
      expect(runner.hasPendingLanguageGuard('b1')).toBe(true);
      vi.advanceTimersByTime(2 * 60 * 1000 + 1);
      expect(runner.hasPendingLanguageGuard('b1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stream closes and no reconnect occurs once idle follows a language-unset chapter_failed', () => {
    const { runner } = makeRunner();
    runner.open('b1', 'gemini-2.5-flash', { chapterIds: [5], force: true }, { chapterId: 5, queueEntryId: 'q1' });
    expect(runner.hasOpenStreamForChapter('b1', 5)).toBe(true);
    onTickFor('b1', 5)({ type: 'chapter_failed', chapterId: 5, errorCode: 'language-unset', errorReason: 'x' } as GenerationTick);
    onTickFor('b1', 5)({ type: 'idle' } as GenerationTick);
    expect(runner.hasOpenStreamForChapter('b1', 5)).toBe(false);
  });

  it('a language-unset chapter_failed is recorded and retrievable via takeChapterFailure', () => {
    const { runner } = makeRunner();
    runner.open('b1', 'gemini-2.5-flash', { chapterIds: [5], force: true }, { chapterId: 5, queueEntryId: 'q1' });
    onTickFor('b1', 5)({ type: 'chapter_failed', chapterId: 5, errorCode: 'language-unset', errorReason: 'x' } as GenerationTick);
    onTickFor('b1', 5)({ type: 'idle' } as GenerationTick);
    const failure = runner.takeChapterFailure('b1', 5);
    expect(failure?.errorCode).toBe('language-unset');
  });
});

/* #3519 — the runner reads the chapter rows only when the loaded-book pair names
   the stream's book AND the rows are set for it. `resetForBook` moves the pair
   alone, `setCurrentBookId` the rows' record alone. */
describe('#3519 — the loaded-book pair and the chapter rows name different books', () => {
  const APART = [
    ['the pair names b2, the rows are set for b1', 'b2', 'b1'],
    ['the pair names b1, the rows are set for b2', 'b1', 'b2'],
  ] as const;
  const rows = [
    ch(1, { state: 'done', progress: 1 }),
    ch(2, { state: 'in_progress', progress: 0.4 }),
    ch(3, { state: 'queued' }),
  ];

  it.each(APART)('open() seeds a placeholder, not the rows, when %s', (_name, pair, rowsFor) => {
    const { store, runner } = makeRunner();
    store.dispatch(manuscriptActions.resetForBook(pair));
    store.dispatch(chaptersSlice.actions.setCurrentBookId(rowsFor));
    store.dispatch(chaptersSlice.actions.setChapters(rows));
    runner.open('b1', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    expect(store.getState().chapters.activeStreams['b1::2']).toMatchObject({
      done: 0,
      total: 1,
      inProgress: 1,
    });
  });

  it.each(APART)('a tick takes its counters from the frame, not the rows, when %s', (_name, pair, rowsFor) => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters(rows));
    runner.open('b1', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    store.dispatch(manuscriptActions.resetForBook(pair));
    store.dispatch(chaptersSlice.actions.setCurrentBookId(rowsFor));
    onTickFor('b1', 2)({
      type: 'progress',
      chapterId: 2,
      characterId: 'narrator',
      progress: 0.9,
      runDone: 7,
      runTotal: 9,
      runInProgress: 2,
    } as unknown as GenerationTick);
    expect(store.getState().chapters.activeStreams['b1::2']).toMatchObject({
      done: 7,
      total: 9,
      inProgress: 2,
    });
    /* And no row was written. */
    expect(store.getState().chapters.chapters).toEqual(rows);
  });
});

/* Plan 286 (Task 24) — a chapter actually rendered with review is stamped
   `reviewChapter: true` on its own live `chapter_complete` (never a
   replay). The runner dispatches `chapters/previewChapterComplete` for
   ANY book on that tick (OD12: no refetch on a plain `chapter_complete`,
   so the dispatch alone must not fire for a tick without the flag), and
   and the deprecated preview-playable dispatch is gone. */
describe('plan 286 — preview completion', () => {
  function recordingRunner() {
    const types: Array<{ type: string; payload?: unknown }> = [];
    const store = configureStore({
      reducer: {
        chapters: chaptersSlice.reducer,
        changeLog: changeLogSlice.reducer,
        revisions: revisionsSlice.reducer,
        notifications: notificationsSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
      },
      middleware: (g) =>
        g().concat(() => (next: (a: unknown) => unknown) => (a: unknown) => {
          types.push(a as { type: string; payload?: unknown });
          return next(a);
        }),
    });
    return { store, runner: createStreamRunner(store), types };
  }

  it('dispatches previewChapterComplete only for reviewChapter, for any book', () => {
    const { store, runner, types } = recordingRunner();
    holdChapterRows(store, 'viewed');
    runner.open('other', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    runner.open('other', 'kokoro-v1', { chapterIds: [2], force: true }, { chapterId: 2 });
    onTickFor(
      'other',
      1,
    )({ type: 'chapter_complete', chapterId: 1, reviewChapter: true, reviewOutcome: 'recorded' } as GenerationTick);
    onTickFor('other', 2)({ type: 'chapter_complete', chapterId: 2 } as GenerationTick);
    const previews = types.filter((t) => t.type === 'chapters/previewChapterComplete');
    expect(previews.map((t) => t.payload)).toEqual([{ bookId: 'other', chapterId: 1, reviewOutcome: 'recorded' }]);
  });

  it('never dispatches revisions/markRevisionPlayable', () => {
    const { store, runner, types } = recordingRunner();
    holdChapterRows(store, 'b1');
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    onTickFor('b1', 1)({ type: 'chapter_complete', chapterId: 1 } as GenerationTick);
    expect(types.some((t) => t.type === 'revisions/markRevisionPlayable')).toBe(false);
  });
});

/* #6724 — the replayed finished chapters that open every stream are marked, so
   nothing re-reads the book for them. */
describe('generation-stream-runner — replayed chapter_complete (#6724)', () => {
  it('marks the replay of an already-done row, and only that', () => {
    const store = makeStore();
    const dispatched: unknown[] = [];
    const runner = createStreamRunner({
      getState: store.getState,
      dispatch: ((a: Parameters<typeof store.dispatch>[0]) => {
        dispatched.push(a);
        return store.dispatch(a);
      }) as typeof store.dispatch,
    });
    holdChapterRows(store, 'b1');
    store.dispatch(
      chaptersSlice.actions.setChapters([
        ch(1, { state: 'done', progress: 1 }),
        ch(2, { state: 'in_progress', progress: 0.5 }),
        ch(3, { state: 'queued' }),
      ]),
    );
    runner.open('b1', 'kokoro-v1', { chapterIds: [3], force: true }, { chapterId: 3 });
    const tick = onTickFor('b1', 3);
    tick({ type: 'resume_from', resumeFromCompletedChapterIds: [1, 2] } as never);
    /* 1 was done here already; 2 finished while no stream of ours heard it. */
    tick({ type: 'chapter_complete', chapterId: 1 } as never);
    tick({ type: 'chapter_complete', chapterId: 2 } as never);
    tick({ type: 'chapter_complete', chapterId: 3 } as never);
    /* A later completion of a replayed chapter (another job re-rendered it). */
    tick({ type: 'chapter_complete', chapterId: 1 } as never);

    const completes = dispatched
      .filter(chaptersSlice.actions.applyGenerationTick.match)
      .map((a) => a.payload)
      .filter((p) => p.type === 'chapter_complete')
      .map((p) => [p.chapterId, !!p.replayed]);
    expect(completes).toEqual([
      [1, true],
      [2, false],
      [3, false],
      [1, false],
    ]);
  });
});

/* #5609 — the read under way may predate the render, and the tick cannot be applied. */
describe('generation-stream-runner — a chapter finishes for a book the page does not hold', () => {
  it('marks that book for a full read, once per finished chapter', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'other');
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    const tick = onTickFor('b1', 1);
    tick({ type: 'progress', chapterId: 1 } as never);
    expect(store.getState().bookMeta.needsFullRead).toEqual({});
    tick({ type: 'chapter_complete', chapterId: 1 } as never);
    expect(store.getState().bookMeta.needsFullRead).toEqual({ b1: 1 });
  });

  it('marks it too when the new take is live and only its details are owed', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'other');
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    const tick = onTickFor('b1', 1);
    tick({ type: 'chapter_failed', chapterId: 1, code: 'synth' } as never);
    expect(store.getState().bookMeta.needsFullRead).toEqual({});
    tick({ type: 'chapter_failed', chapterId: 1, code: 'take_details_pending' } as never);
    expect(store.getState().bookMeta.needsFullRead).toEqual({ b1: 1 });
  });

  it('marks nothing while the page holds the book', () => {
    const { store, runner } = makeRunner();
    holdChapterRows(store, 'b1');
    store.dispatch(chaptersSlice.actions.setChapters([ch(1)]));
    runner.open('b1', 'kokoro-v1', { chapterIds: [1], force: true }, { chapterId: 1 });
    onTickFor('b1', 1)({ type: 'chapter_complete', chapterId: 1 } as never);
    expect(store.getState().bookMeta.needsFullRead).toEqual({});
  });
});
