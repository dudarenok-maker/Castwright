/* #6488 — a `ready` stage saved by an older version stored chapter 3 both for
   "chapter 3" and for "none named" (the #4212 `chapterExplicit` flag told them
   apart). Restoring it through the real store must read it that way once. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { uiActions } from './ui-slice';

afterEach(() => {
  localStorage.clear();
  vi.resetModules();
});

const base = { kind: 'ready', bookId: 'b1', view: 'manuscript', openProfileId: null } as const;

/* A fresh copy of the app's store, as after a page load. */
async function boot() {
  vi.resetModules();
  const app = await import('./index');
  await vi.waitFor(() => expect(app.persistor.getState().bootstrapped).toBe(true));
  return app;
}

async function restore(version: number, saved: Record<string, unknown>) {
  localStorage.setItem(
    'persist:ui',
    JSON.stringify({
      stage: JSON.stringify({ ...base, ...saved }),
      _persist: JSON.stringify({ version, rehydrated: true }),
    }),
  );
  const { store, persistor } = await boot();
  /* Drain this store's own write, so it cannot land on the next case's blob. */
  await persistor.flush();
  return store.getState().ui.stage;
}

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
    const first = await boot();
    first.store.dispatch(uiActions.hydrateFromUrl({ ...base, currentChapterId: 3 }));
    await first.persistor.flush();
    const { store, persistor } = await boot();
    await persistor.flush();
    expect(store.getState().ui.stage).toEqual({ ...base, currentChapterId: 3 });
  });
});
