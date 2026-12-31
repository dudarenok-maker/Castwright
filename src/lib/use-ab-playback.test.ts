import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAbPlayback } from './use-ab-playback';

const set = (el: HTMLAudioElement, name: string, value: unknown) =>
  Object.defineProperty(el, name, { configurable: true, writable: true, value });

/* #6918 — the same fault as the mini player: an errored element plays nothing
   until load(). */
describe('useAbPlayback — after a media error (#6918)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function started() {
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (
      this: HTMLAudioElement,
    ) {
      set(this, 'error', null);
      set(this, 'currentTime', 0);
    });
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const view = renderHook(() => useAbPlayback({ urlA: '/a.mp3', urlB: '/b.mp3' }));
    await act(() => view.result.current.playA());
    view.rerender();
    const el = view.result.current.audioRefs.A!;
    set(el, 'currentTime', 42);
    return { view, el, load, play };
  }

  async function breakAudio(el: HTMLAudioElement) {
    set(el, 'error', { code: 2 });
    await act(async () => {
      el.onerror?.(new Event('error'));
    });
  }

  it('stops showing "playing", then reloads and resumes on the next play', async () => {
    const { view, el, load, play } = await started();
    await breakAudio(el);
    expect(view.result.current.playing).toBeNull();

    play.mockClear();
    await act(() => view.result.current.playA());
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.invocationCallOrder[0]).toBeLessThan(play.mock.invocationCallOrder[0]);
    expect(el.currentTime).toBe(42);
  });

  it('keeps the position when the first retry fails too', async () => {
    const { view, el } = await started();
    await breakAudio(el);
    await act(() => view.result.current.playA());
    set(el, 'currentTime', 0); // the reload never got as far as the old position
    await breakAudio(el);
    await act(() => view.result.current.playA());
    expect(el.currentTime).toBe(42);
  });

  it('lets a segment start override the old position', async () => {
    const { view, el } = await started();
    await breakAudio(el);
    await act(() => view.result.current.playA({ start: 5 }));
    expect(el.currentTime).toBe(5);
  });
});
