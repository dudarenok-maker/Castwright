/* #4013 (plan 302) — the cover is settled on the details screen, before the
   analysis starts, and the same image is on the Analysing screen.

   Mock mode: every cover and preview URL is the Vite-imported fixture asset, so
   the spec also fails on any request that leaves this machine. Images are
   checked by `naturalWidth`: an <img> with a broken `src` is still "visible". */

import { test, expect, type Locator } from '@playwright/test';
import { waitForRouteReady } from './helpers';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);

async function expectLoadedImage(img: Locator): Promise<void> {
  await expect(img).toBeVisible();
  await expect
    .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(0);
}

test('the cover picked on the details screen is the one on Analysing', async ({ page }) => {
  const external: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && !LOCAL_HOSTS.has(url.hostname)) external.push(url.href);
  });

  await page.goto('/#/new');
  await page.getByRole('button', { name: /Paste text/i }).click();
  await page.locator('textarea').fill('# The Cover Test Book\n\n# Chapter 1\n\nA short paragraph.\n');
  await page.getByRole('button', { name: /Upload pasted text/i }).click();

  const tile = page.getByTestId('confirm-cover-tile');
  const tileImage = tile.getByTestId('confirm-cover-image');
  await expect(tile.getByText('Found on OpenLibrary')).toBeVisible();
  await expectLoadedImage(tileImage);

  await tile.getByRole('button', { name: 'Change' }).click();
  await page.getByTestId('cover-designed').click();
  await expect(tile.getByText('Designed cover')).toBeVisible();
  await expectLoadedImage(tileImage);
  const chosenSrc = await tileImage.getAttribute('src');

  await page.getByPlaceholder(/Ursula K\. Le Guin/i).fill('E2E Author');
  await page.getByRole('button', { name: /Save book and start analysis/i }).click();
  await expect(page).toHaveURL(/#\/books\/.+\/analysing$/);
  await waitForRouteReady(page);

  const analysingImage = page.getByTestId('analysing-cover-image');
  await expectLoadedImage(analysingImage);
  /* In mock mode the confirm response and the designed preview name the same
     fixture asset. */
  await expect(analysingImage).toHaveAttribute('src', chosenSrc!);

  expect(external, 'requests that left this machine').toEqual([]);
});
