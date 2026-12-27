/* #6488 — a `ready` stage saved by an older version stored chapter 3 both for
   "chapter 3" and for "none named" (the #4212 `chapterExplicit` flag told them
   apart). Restoring it through the real store must read it that way once. */

import { describe, it, expect, vi, afterEach } from 'vitest';

afterEach(() => {
  localStorage.clear();
  vi.resetModules();
});

async function restore(version: number, saved: Record<string, unknown>) {
  const stage = { kind: 'ready', bookId: 'b1', view: 'manuscript', openProfileId: null, ...saved };
  localStorage.setItem(
    'persist:ui',
    JSON.stringify({
      stage: JSON.stringify(stage),
      _persist: JSON.stringify({ version, rehydrated: true }),
    }),
  );
  vi.resetModules();
  const { store, persistor } = await import('./index');
  await vi.waitFor(() => expect(persistor.getState().bootstrapped).toBe(true));
  /* Drain this store's own write, so it cannot land on the next case's blob. */
  await persistor.flush();
  return store.getState().ui.stage;
}

const base = { kind: 'ready', bookId: 'b1', view: 'manuscript', openProfileId: null };

describe('restoring a saved ready stage (#6488)', () => {
  it.each([
    ['chapter 3 without the flag', { currentChapterId: 3 }, null],
    ['chapter 3 with the flag false', { currentChapterId: 3, chapterExplicit: false }, null],
    ['chapter 3 with the flag true', { currentChapterId: 3, chapterExplicit: true }, 3],
    ['another chapter', { currentChapterId: 5, chapterExplicit: false }, 5],
  ])('from an older version: %s', async (_name, saved, expected) => {
    expect(await restore(3, saved)).toEqual({ ...base, currentChapterId: expected });
  });

  it('keeps a chapter 3 saved by this version', async () => {
    expect(await restore(4, { currentChapterId: 3 })).toEqual({ ...base, currentChapterId: 3 });
  });
});
