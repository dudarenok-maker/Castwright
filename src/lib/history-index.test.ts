import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  countHistoryEntries,
  holdHistoryEntry,
  ignoreMovesOfZero,
  isReturnToHeldEntry,
} from './history-index';

const idx = () => window.history.state?.idx;
const popped = () =>
  new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));

/* A plain link or a typed address: a new entry without state, then `popstate`. */
function arrive(hash: string, how: 'pushState' | 'replaceState' = 'pushState') {
  window.history[how](null, '', hash);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/* jsdom has no `navigation`: this is the rule for browsers without it. */
describe('history entries the router did not make (#7083)', () => {
  let note: () => void;
  afterEach(() => vi.restoreAllMocks());
  beforeAll(() => {
    window.history.pushState(null, '', '#/old');
    note = countHistoryEntries();
  });

  it('gives the entry the page loads on a count no earlier entry can have', () => {
    expect(window.history.length).toBe(2);
    expect(idx()).toBe(1);
  });

  it('leaves an old entry without a count as it is when the page moves to it', async () => {
    window.history.replaceState(null, '', '#/older');
    window.history.pushState({ idx: 5 }, '', '#/book');
    note();
    const back = holdHistoryEntry();
    const arrived = popped();
    window.history.back();
    await arrived;
    expect(window.location.hash).toBe('#/older');
    expect(window.history.state).toBeNull();
    /* The router did not hold the page here, so the address stays with it. */
    expect(back()).toBeUndefined();
    const forward = popped();
    window.history.forward();
    await forward;
    expect(idx()).toBe(5);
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
    const returned: boolean[] = [];
    const look = () => returned.push(isReturnToHeldEntry());
    window.addEventListener('popstate', look);
    await back();
    window.removeEventListener('popstate', look);
    expect(window.location.hash).toBe('#/book');
    expect(returned).toEqual([true]);
    expect(isReturnToHeldEntry()).toBe(false);
  });

  it('goes one step when the count is too high for the whole way', async () => {
    window.history.replaceState({ idx: 1 }, '', '#/a');
    window.history.pushState({ idx: 7 }, '', '#/book');
    const back = holdHistoryEntry();
    const arrived = popped();
    window.history.back();
    await arrived;
    const go = vi.spyOn(window.history, 'go');
    await back();
    expect(go.mock.calls).toEqual([[6], [1]]);
    expect(window.location.hash).toBe('#/book');
  });

  it('does not repeat a move that goes nowhere', async () => {
    const back = holdHistoryEntry();
    const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
    window.history.pushState({ idx: 9 }, '', '#/elsewhere');
    await back();
    expect(go.mock.calls).toEqual([[-2], [-1]]);
  });

  /* The single step lands and is then undone, as the router does to a move it blocks. */
  it('gives up when a round got no closer to the held entry', async () => {
    window.history.replaceState({ idx: 5 }, '', '#/book');
    const back = holdHistoryEntry();
    window.history.replaceState({ idx: 3 }, '', '#/elsewhere');
    const go = vi.spyOn(window.history, 'go').mockImplementation((by) => {
      if (by !== 1) return;
      window.history.replaceState({ idx: 4 }, '', '#/typed');
      window.dispatchEvent(new PopStateEvent('popstate'));
      setTimeout(() => {
        window.history.replaceState({ idx: 3 }, '', '#/elsewhere');
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, 10);
    });
    await back();
    expect(go.mock.calls).toEqual([[2], [1]]);
  });

  it('keeps a move of zero from the router while the page is covered', () => {
    const heard = vi.fn();
    window.addEventListener('popstate', heard);
    const uncover = ignoreMovesOfZero();
    window.history.replaceState({ idx: 2 }, '', '#/a');
    note();
    arrive('#/a', 'replaceState');
    expect(heard).not.toHaveBeenCalled();
    arrive('#/b');
    expect(heard).toHaveBeenCalledTimes(1);

    /* The router takes an entry without a count for 0. */
    window.history.replaceState(null, '', '#/c');
    note();
    window.history.replaceState({ idx: 0 }, '', '#/d');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(heard).toHaveBeenCalledTimes(1);

    uncover();
    arrive('#/d', 'replaceState');
    expect(heard).toHaveBeenCalledTimes(2);
    window.removeEventListener('popstate', heard);
  });
});

describe('with the Navigation API (#7083)', () => {
  type Entry = { key: string; index: number };
  const at = (currentEntry: Entry) => vi.stubGlobal('navigation', { currentEntry });
  const pop = () => window.dispatchEvent(new PopStateEvent('popstate'));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('counts by the place of the entry, whatever count it had', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((key, index) => ({ key, index }));
    window.history.replaceState({ idx: 4, key: 'k' }, '', '#/c');
    at(c);
    const note = countHistoryEntries();
    at(b);
    window.history.replaceState(null, '', '#/b');
    pop();
    expect(idx()).toBe(3);
    at(a);
    window.history.replaceState({ idx: 4, usr: 1 }, '', '#/a');
    pop();
    expect(window.history.state).toEqual({ idx: 2, usr: 1 });

    /* The router pushes, then a link to the same address replaces that entry. */
    const d = { key: 'd', index: 1 };
    at(d);
    window.history.replaceState({ idx: 3 }, '', '#/d');
    note();
    at({ key: 'd', index: 1 });
    d.index = -1;
    window.history.replaceState(null, '', '#/d');
    pop();
    expect(idx()).toBe(3);
  });

  it('does not move towards a held entry that is gone', async () => {
    at({ key: 'book', index: 4 });
    window.history.replaceState({ idx: 4 }, '', '#/book');
    const note = countHistoryEntries();
    const back = holdHistoryEntry();
    window.history.replaceState({ idx: 2 }, '', '#/typed');
    vi.stubGlobal('navigation', {
      currentEntry: { key: 'typed', index: 2 },
      entries: () => [{ key: 'typed' }],
    });
    note();
    const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
    await back();
    expect(go).not.toHaveBeenCalled();
  });

  it('counts on when the browser drops its oldest entry', () => {
    const last = { key: 'last', index: 49 };
    at(last);
    window.history.replaceState({ idx: 49 }, '', '#/last');
    countHistoryEntries();
    last.index = 48;
    at({ key: 'new', index: 49 });
    window.history.replaceState(null, '', '#/new');
    pop();
    expect(idx()).toBe(50);
  });
});
