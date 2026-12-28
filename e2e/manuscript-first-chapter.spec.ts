/* #6398 / #6488 — an address naming no chapter opens the Manuscript on the first
   chapter, text and all.

   The mock books carry text only in chapter 3, so the specs add or replace
   sentences through the dev-only `window.__store__` hook, the same way
   manuscript-scene-divider does. */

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

test('a book opened without ?chapter= shows chapter 1; a picked chapter 3 stays', async ({
  page,
}) => {
  /* A history entry to come back to. */
  await page.goto('/#/books/sb/cast');
  await expect(page.getByRole('button', { name: 'Manuscript', exact: true })).toBeVisible({
    timeout: 15_000,
  });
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
    const { manuscript } = store.getState() as {
      manuscript: {
        bookId: string | null;
        manuscriptId: string | null;
        title: string | null;
        sentences: unknown[];
      };
    };
    store.dispatch({
      type: 'manuscript/hydrateFromBookState',
      payload: {
        state: {
          bookId: manuscript.bookId,
          manuscriptId: manuscript.manuscriptId,
          title: manuscript.title,
        },
        sentences: [
          { id: 1, chapterId: 1, characterId: 'narrator', text: 'First sentence of chapter 1.' },
          ...manuscript.sentences,
        ],
      },
    });
  });

  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toContainText('Chapter 1');
  await expect(page.getByText('First sentence of chapter 1.')).toBeVisible();
  expect(new URL(page.url()).hash).not.toContain('chapter=');

  await page.getByRole('button', { name: /^CH 03/ }).click();
  await expect(heading).toContainText('Chapter 3');
  await expect(page).toHaveURL(/manuscript\?chapter=3$/);

  await page.reload();
  await expect(heading).toContainText('Chapter 3', { timeout: 15_000 });
  await expect(page).toHaveURL(/manuscript\?chapter=3$/);

  await page.goBack();
  await expect(page).toHaveURL(/#\/books\/sb\/cast$/);
});
