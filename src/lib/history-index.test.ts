import { beforeAll, describe, expect, it, vi } from 'vitest';
import { countHistoryEntries, holdHistoryEntry, onHeldEntry } from './history-index';

const idx = () => window.history.state?.idx;
const popped = () =>
  new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));

/* A plain link or a typed address: a new entry without state, then `popstate`. */
function arrive(hash: string, how: 'pushState' | 'replaceState' = 'pushState') {
  window.history[how](null, '', hash);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

describe('history entries the router did not make (#7083)', () => {
  let note: () => void;
  beforeAll(() => {
    note = countHistoryEntries();
  });

  it('counts on from the entry the page was on, also after a navigation of the router', () => {
    window.history.replaceState({ idx: 4 }, '', '#/a');
    note();
    arrive('#/b');
    expect(idx()).toBe(5);
    arrive('#/c');
    expect(idx()).toBe(6);
    window.history.pushState({ idx: 7, key: 'k' }, '', '#/d');
    note();
    arrive('#/e');
    expect(idx()).toBe(8);
  });

  it('keeps the count when a link to the address shown replaces the entry', () => {
    window.history.replaceState({ idx: 2 }, '', '#/a');
    note();
    arrive('#/a', 'replaceState');
    expect(idx()).toBe(2);
  });

  it('leaves the count and the rest of the state of other entries alone', () => {
    window.history.replaceState({ idx: 3, key: 'k', usr: 1 }, '', '#/a');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(window.history.state).toEqual({ idx: 3, key: 'k', usr: 1 });
  });

  it('goes back to the held entry, and does nothing on it', async () => {
    window.history.replaceState({ idx: 1 }, '', '#/a');
    window.history.pushState({ idx: 2 }, '', '#/b');
    window.history.pushState({ idx: 3 }, '', '#/book');
    const back = holdHistoryEntry();
    expect(back()).toBeUndefined();
    const arrived = popped();
    window.history.go(-2);
    await arrived;
    expect(onHeldEntry()).toBe(false);
    await back();
    expect(window.location.hash).toBe('#/book');
    expect(onHeldEntry()).toBe(true);
  });

  it('gives up when the entry cannot be reached', async () => {
    const back = holdHistoryEntry();
    const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
    window.history.pushState({ idx: 9 }, '', '#/elsewhere');
    await back();
    expect(go).toHaveBeenCalledTimes(20);
    go.mockRestore();
  });
});
