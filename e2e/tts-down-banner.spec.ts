/* #6426 — when the voice-engine supervisor gives up, an amber alert with a
   restart button shows on every screen, a book-less one included. Mock mode
   answers api.getSidecarHealth() in-process, so the state is seeded through the
   `__SEED_SIDECAR_HEALTH__` window global read by mockGetSidecarHealth(). */

import { test, expect, type Page } from '@playwright/test';
import { waitForRouteReady } from './helpers';

async function seedHealth(page: Page, seed: Record<string, unknown>): Promise<void> {
  await page.addInitScript((health) => {
    (window as unknown as Record<string, unknown>).__SEED_SIDECAR_HEALTH__ = health;
  }, seed);
}

/* Mock mode keeps Kokoro resident, hence `kokoroLoaded: false`; see
   removeTtsPills(). */
const DOWN = { status: 'unreachable', proxy: 'sidecar', ttsDown: true, kokoroLoaded: false };

/* Layout also mounts the notice banner whenever a TTS pill is on screen, and
   mock mode always has one (a local default engine). A Gemini default with
   nothing resident has none, so `ttsDown` alone has to mount the banner.
   Waits for hydration first, which would otherwise overwrite the dispatch. */
async function removeTtsPills(page: Page): Promise<void> {
  type Store = {
    getState: () => { account: { hydrated: boolean } };
    dispatch: (action: unknown) => void;
  };
  await page.waitForFunction(
    () => (window as unknown as { __store__: Store }).__store__.getState().account.hydrated,
  );
  await page.evaluate(() => {
    (window as unknown as { __store__: Store }).__store__.dispatch({
      type: 'account/setDefaultTtsModelKey',
      payload: 'gemini-2.5-flash',
    });
  });
}

/* `#/` is the books library. */
async function openLibrary(page: Page): Promise<void> {
  await page.goto('/#/');
  await waitForRouteReady(page);
  await removeTtsPills(page);
}

const downAlert = (page: Page) =>
  page.getByRole('alert').filter({ hasText: 'The voice engine is down' });
const restartButton = (page: Page) => page.getByRole('button', { name: 'Restart voice engine' });

test('a voice engine that is down shows an alert whose button restarts it', async ({ page }) => {
  await seedHealth(page, DOWN);
  await openLibrary(page);

  await expect(downAlert(page)).toBeVisible();
  await expect(restartButton(page)).toBeVisible();

  await restartButton(page).click();
  await expect(page.getByText('Voice engine restarted.')).toBeVisible();
});

test('without a down voice engine there is no such alert', async ({ page }) => {
  await seedHealth(page, { kokoroLoaded: false });
  await openLibrary(page);
  /* Nothing on screen marks the first health poll as answered, so give the mock
     (80 ms) a generous margin before asserting absence. */
  await page.waitForTimeout(1_000);

  await expect(downAlert(page)).toHaveCount(0);
  await expect(restartButton(page)).toHaveCount(0);
});

test('at 390px the restart button is visible and nothing overflows sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedHealth(page, DOWN);
  await openLibrary(page);

  await expect(restartButton(page)).toBeVisible();
  const box = await restartButton(page).boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
});
