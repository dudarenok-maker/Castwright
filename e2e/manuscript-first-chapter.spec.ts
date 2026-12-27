/* #6398 — a book without a chapter 3 opens on its first chapter, text and all.

   The route names chapter 3 when the address names none. The mock books are
   longer than that, so the spec cuts `sb` down to chapters 1 and 2 through the
   dev-only `window.__store__` hook, the same way manuscript-scene-divider does. */

import { test, expect } from '@playwright/test';

test('a two-chapter book opened without ?chapter= shows chapter 1 and its text', async ({
  page,
}) => {
  await page.goto('/#/books/sb/manuscript');
  await expect(page.getByRole('heading', { name: /^Chapters$/, level: 2 })).toBeVisible({
    timeout: 15_000,
  });

  await page.evaluate(() => {
    const store = (
      window as unknown as {
        __store__: { getState: () => unknown; dispatch: (a: unknown) => unknown };
      }
    ).__store__;
    const { manuscript, chapters } = store.getState() as {
      manuscript: { bookId: string | null; manuscriptId: string | null; title: string | null };
      chapters: { chapters: Array<{ id: number; excluded?: boolean }> };
    };
    store.dispatch({
      type: 'chapters/setChapters',
      payload: chapters.chapters
        .filter((c) => c.id === 1 || c.id === 2)
        .map((c) => ({ ...c, excluded: false })),
    });
    store.dispatch({
      type: 'manuscript/hydrateFromBookState',
      payload: {
        state: {
          bookId: manuscript.bookId,
          manuscriptId: manuscript.manuscriptId,
          title: manuscript.title,
        },
        sentences: [1, 2].map((chapterId) => ({
          id: 1,
          chapterId,
          characterId: 'narrator',
          text: `First sentence of chapter ${chapterId}.`,
        })),
      },
    });
  });

  expect(new URL(page.url()).hash).not.toContain('chapter=');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Chapter 1');
  await expect(page.getByText('First sentence of chapter 1.')).toBeVisible();
});
