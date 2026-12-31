/* A book opens from the keyboard (#6860), in the card view and the table view. jsdom does not
   turn Enter or Space on a button into a click, and has no Tab order, so this needs a browser. */

import { test, expect, type Locator, type Page } from '@playwright/test';

async function openLibrary(page: Page, view: 'card' | 'table') {
  await page.addInitScript((v) => window.localStorage.setItem('library.viewMode', v), view);
  await page.goto('/');
  await expect(page.getByTestId(`library-view-mode-${view}`)).toHaveAttribute(
    'aria-pressed',
    'true',
    { timeout: 10_000 },
  );
}

async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 120; i++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error('Tab never reached the target');
}

for (const view of ['card', 'table'] as const) {
  test.describe(`${view} view`, () => {
    for (const key of ['Enter', 'Space']) {
      test(`Tab reaches the book title and ${key} opens the book`, async ({ page }) => {
        await openLibrary(page, view);
        await tabTo(page, page.getByRole('button', { name: 'Solway Bay', exact: true }));
        await page.keyboard.press(key);
        await expect(page).toHaveURL(/#\/books\/sb\//, { timeout: 5_000 });
      });
    }

    test("Enter on the book's menu opens only the menu, and a dialog opens no book", async ({
      page,
    }) => {
      await openLibrary(page, view);
      /* 'sb' is the first book on the page in both views, so its title comes just before or
         after its menu; the card menu has no per-book name, hence the scoping. */
      const book =
        view === 'card'
          ? page.locator('article', { has: page.getByTestId('book-meta-strip-sb') })
          : page.getByTestId('library-table-row-sb');
      const menu = book.getByRole('button', {
        name: view === 'card' ? 'Book options' : 'Actions for Solway Bay',
      });
      await tabTo(page, menu);
      const library = page.url();
      await page.keyboard.press('Enter');
      const edit = page.getByRole('button', { name: 'Edit details' });
      await expect(edit).toBeVisible();
      expect(page.url()).toBe(library);
      await tabTo(page, edit);
      await page.keyboard.press('Enter');
      const cancel = page.getByRole('button', { name: 'Cancel' });
      await tabTo(page, cancel);
      await page.keyboard.press('Enter');
      await expect(cancel).toBeHidden();
      expect(page.url()).toBe(library);
    });
  });
}

test('a long title on a card is still cut off with dots', async ({ page }) => {
  await openLibrary(page, 'card');
  const title = page.getByRole('button', { name: 'Solway Bay', exact: true });
  await expect(title).toBeVisible();
  const cut = await title.evaluate((el) => {
    el.textContent = 'A very long book title '.repeat(12);
    return {
      overflows: el.scrollWidth > el.clientWidth,
      fits: el.getBoundingClientRect().width <= el.parentElement!.getBoundingClientRect().width,
      ellipsis: getComputedStyle(el).textOverflow,
    };
  });
  expect(cut).toEqual({ overflows: true, fits: true, ellipsis: 'ellipsis' });
});
