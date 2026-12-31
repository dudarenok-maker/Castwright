/* #7018 — the question before restoring a snapshot of a different import, in a
 * real browser: what jsdom cannot show is the focus order, and what a double
 * click hits once the dialog is on screen. Mock mode marks the older snapshot. */

import { test, expect, type Page } from '@playwright/test';

async function openList(page: Page) {
  await page.goto('/#/account');
  await page.getByTestId('account-backup-book-picker').selectOption({ index: 1 });
  const row = page
    .getByTestId('account-backup-snapshot')
    .filter({ hasText: 'from a different import of this book' });
  await expect(row).toHaveCount(1);
  return row.getByRole('button', { name: 'Restore' });
}

const centre = async (of: ReturnType<Page['getByRole']>) => {
  const box = (await of.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

for (const width of [360, 1280]) {
  test.describe(`restore question at ${width} px (#7018)`, () => {
    test.use({ viewport: { width, height: 740 } });

    test('takes the focus, keeps Tab inside, and Escape gives the focus back', async ({ page }) => {
      const restore = await openList(page);
      await restore.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Restore snapshot' });
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
        await page.keyboard.press(key);
        await expect(dialog.locator(':focus')).toHaveCount(1);
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(restore).toBeFocused();
    });

    test("a double click on a row's Restore leaves the question unanswered", async ({ page }) => {
      const restore = await openList(page);
      await restore.click();
      const dialog = page.getByRole('dialog', { name: 'Restore snapshot' });
      const confirm = dialog.getByRole('button', { name: 'Restore' });
      /* The dialog fades in; its box does not move. */
      const target = await centre(confirm);
      await page.keyboard.press('Escape');
      /* Put the row's button under the dialog's, where the page can scroll that far. */
      const from = await centre(restore);
      await page.mouse.move(from.x, from.y);
      await page.mouse.wheel(0, from.y - target.y);
      await expect.poll(async () => Math.abs((await centre(restore)).y - from.y)).toBeGreaterThan(0);
      const at = await centre(restore);
      await page.mouse.dblclick(at.x, at.y);
      await expect(dialog).toBeVisible();
      await expect(page.getByText(/^Restored from/)).toHaveCount(0);
    });
  });
}
