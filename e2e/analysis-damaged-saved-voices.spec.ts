/* #6868 — a run on a book whose saved voices are damaged stops and asks. Only the button on the
   Analysing screen lets that one run go on, and it asks once more first. Mock mode: the seam
   `__castwrightMockDamagedVoices` damages the voices and records the flag of every start; that the
   file is kept is the server's test (server/src/routes/analysis.damaged-voices.test.ts). */

import { test, expect, type Page } from '@playwright/test';
import { waitForRouteReady } from './helpers';

const starts = (page: Page): Promise<unknown[]> =>
  page.evaluate(() =>
    (globalThis as unknown as { __castwrightMockDamagedVoices: unknown[] }).__castwrightMockDamagedVoices.map((flag) => flag ?? null),
  );

test('damaged saved voices stop the analysis until the user goes on without them', async ({ page }) => {
  await page.addInitScript(() => {
    (globalThis as unknown as { __castwrightMockDamagedVoices: unknown[] }).__castwrightMockDamagedVoices = [];
  });
  await page.goto('/#/new');
  await page.getByRole('button', { name: /Paste text/i }).click();
  await page.locator('textarea').fill('# The Damaged Voices Book\n\n# Chapter 1\n\nA short paragraph.\n');
  await page.getByRole('button', { name: /Upload pasted text/i }).click();
  await page.getByPlaceholder(/Ursula K\. Le Guin/i).fill('E2E Author');
  await page.getByRole('button', { name: /Save book and start analysis/i }).click();
  await expect(page).toHaveURL(/#\/books\/.+\/analysing$/);
  await waitForRouteReady(page);
  await page.getByRole('button', { name: /Start analysis/i }).click();

  const goOn = page.getByRole('button', { name: 'Analyse without the saved voices' });
  await expect(goOn).toBeVisible();
  await expect(page.getByText(/saved voices are damaged/).first()).toBeVisible();
  await expect(page.getByText(/damaged file is kept beside the book/)).toBeVisible();

  /* "Try again" asks again, and so does a No. */
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(async () => (await starts(page)).length).toBeGreaterThan(1);
  await expect(goOn).toBeVisible();
  page.once('dialog', (dialog) => void dialog.dismiss());
  await goOn.click();
  await expect(goOn).toBeVisible();
  expect(await starts(page)).not.toContain(true);

  page.once('dialog', (dialog) => void dialog.accept());
  await goOn.click();
  await expect(page).toHaveURL(/#\/books\/.+\/confirm/, { timeout: 30_000 });
  expect((await starts(page)).filter((flag) => flag === true)).toHaveLength(1);
});
