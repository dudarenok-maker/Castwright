/* #6866 — while characters are being merged the page takes no input: an edit made then would
 * write the merged-away character back. The merge request is held open through
 * `window.__mockMergeHold`, then released. Desktop, tablet and phone sizes.
 */

import { test, expect, type Page } from '@playwright/test';

/* Cold boot → upload → confirm cast → Eliza's drawer → pick Marcus. */
async function chooseMerge(page: Page) {
  await page.goto('/');
  await page
    .getByRole('button', { name: /Start a new book/i })
    .first()
    .click();
  await page.getByRole('button', { name: /Paste text/i }).click();
  await page.locator('textarea').fill('# Merge Block Test\n\n# Chapter 1\n\nA tiny paragraph.\n');
  await page.getByRole('button', { name: /Upload pasted text/i }).click();
  await page.getByPlaceholder(/Ursula K\. Le Guin/i).fill('E2E Author');
  await page.getByRole('button', { name: /Save book and start analysis/i }).click();
  await page.getByRole('button', { name: /Start analysis/i }).click();
  await expect(page).toHaveURL(/#\/books\/.+\/confirm$/, { timeout: 15_000 });
  await page.getByText('Eliza Gray').first().click();
  await expect(page).toHaveURL(/profile=eliza/);
  await page.getByRole('button', { name: /Merge Eliza into another character/i }).click();
  await page.getByRole('button', { name: /Merge target/i }).click();
  const picker = page.getByRole('dialog', { name: /Reassign speaker/i });
  await picker.getByPlaceholder('Search character…').fill('Marc');
  await picker.getByRole('option').first().click();
}

const holdMerge = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as {
      __mockMergeHold?: Promise<void>;
      __releaseMerge?: () => void;
      __keys: number;
    };
    w.__mockMergeHold = new Promise<void>((resolve) => (w.__releaseMerge = resolve));
    w.__keys = 0;
    window.addEventListener('keydown', () => w.__keys++);
  });
const keysHeard = (page: Page) =>
  page.evaluate(() => (window as unknown as { __keys: number }).__keys);

for (const [size, viewport] of [
  ['desktop', { width: 1280, height: 800 }],
  ['tablet', { width: 820, height: 1180 }],
  ['phone', { width: 375, height: 667 }],
] as const) {
  test(`the page is blocked while characters are merged (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await chooseMerge(page);
    await holdMerge(page);
    const merge = page.getByRole('button', { name: /^Merge$/i });
    const where = (await merge.boundingBox())!;
    const url = page.url();
    await merge.click();

    const cover = page.getByTestId('merge-cover');
    await expect(cover).toContainText('Merging characters…');
    await expect(page.locator('#root')).toHaveAttribute('inert', '');
    const box = (await cover.boundingBox())!;
    expect(box).toEqual({ x: 0, y: 0, ...viewport });

    /* A click where Merge was, and at the corners, reaches the cover only. */
    for (const [x, y] of [
      [where.x + where.width / 2, where.y + where.height / 2],
      [8, 8],
      [viewport.width - 8, 8],
    ]) {
      expect(
        await page.evaluate(
          ([px, py]) => !!document.elementFromPoint(px, py)?.closest('[data-testid="merge-cover"]'),
          [x, y],
        ),
      ).toBe(true);
      await page.mouse.click(x, y);
    }
    for (const key of ['Escape', 'Tab', 'Enter', 'Space', 'm', 'j']) await page.keyboard.press(key);
    expect(await keysHeard(page)).toBe(0);
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    /* Back would leave the app from here: the browser asks, and the answer is no. */
    const asked: string[] = [];
    page.on('dialog', (dialog) => {
      asked.push(dialog.type());
      void dialog.dismiss();
    });
    await page.evaluate(() => history.back());
    await expect.poll(() => asked).toEqual(['beforeunload']);
    await expect(page).toHaveURL(url);
    await expect(cover).toBeVisible();

    await page.evaluate(() =>
      (window as unknown as { __releaseMerge: () => void }).__releaseMerge(),
    );
    await expect(cover).toBeHidden();
    await expect(page.locator('#root')).not.toHaveAttribute('inert', '');
    await expect(page).not.toHaveURL(/profile=eliza/);
    await page.keyboard.press('m');
    expect(await keysHeard(page)).toBe(1);
    await page.goBack();
    await expect(page).not.toHaveURL(/\/confirm$/);
  });
}

test('a failed merge gives the focus back to the pressed button', async ({ page }) => {
  await chooseMerge(page);
  await page.evaluate(() => {
    const w = window as unknown as { __mockMergeHold?: Promise<void>; __failMerge?: () => void };
    w.__mockMergeHold = new Promise<void>(
      (_, reject) => (w.__failMerge = () => reject(new Error('the merge failed'))),
    );
  });
  const merge = page.getByRole('button', { name: /^Merge$/i });
  await merge.click();
  await expect(page.getByTestId('merge-cover')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __failMerge: () => void }).__failMerge());

  await expect(page.getByTestId('merge-cover')).toBeHidden();
  await expect(merge).toBeEnabled();
  await expect(merge).toBeFocused();
});

/* The app replaces its history entry as views change, so the entries behind Cast are made
   here, carrying the router's own index. */
test('two quick Backs during a merge leave the address and the screen in step', async ({ page }) => {
  await chooseMerge(page);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).first().click();
  await page.getByRole('button', { name: /Confirm cast and design voices/i }).click();
  await expect(page).toHaveURL(/\/cast$/);
  await page.evaluate(() => {
    const cast = location.hash;
    const entries = [cast.replace('/cast', '/manuscript'), cast.replace('/cast', '/generate'), cast];
    entries.forEach((url, i) => {
      history.pushState({ idx: i + 1 }, '', url);
      dispatchEvent(new PopStateEvent('popstate'));
    });
  });
  await page.getByText('Reluctant stowaway').first().click();
  await page.getByRole('button', { name: /Merge Eliza into another character/i }).click();
  await page.getByRole('button', { name: /Merge target/i }).click();
  const picker = page.getByRole('dialog', { name: /Reassign speaker/i });
  await picker.getByPlaceholder('Search character…').fill('Marc');
  await picker.getByRole('option').first().click();
  await expect(page).toHaveURL(/\/cast\?profile=eliza/);
  const url = page.url();
  await page.evaluate(() => {
    const w = window as unknown as { __mockMergeHold?: Promise<void>; __failMerge?: () => void };
    w.__mockMergeHold = new Promise<void>(
      (_, reject) => (w.__failMerge = () => reject(new Error('the merge failed'))),
    );
  });
  /* The suggestion cards have their own Merge buttons; the drawer's comes last. */
  await page.getByRole('button', { name: /^Merge$/i }).last().click();
  await expect(page.getByTestId('merge-cover')).toBeVisible();
  await page.evaluate(() => {
    history.back();
    history.back();
  });
  await expect(page).toHaveURL(/\/manuscript/);

  await page.evaluate(() => (window as unknown as { __failMerge: () => void }).__failMerge());
  await expect(page.getByTestId('merge-cover')).toBeHidden();
  await expect(page).toHaveURL(url);
});
