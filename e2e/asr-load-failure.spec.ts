/* #2131 — a Whisper model the sidecar cannot load shows as a dismissible row
 * under the top bar and as a warning on the "Content-QA (Whisper) model" setting.
 * Mock mode answers api.getSidecarHealth() in-process, so page.route() cannot
 * intercept it; the failure is seeded through the `__SEED_...__` window globals
 * read by mockGetSidecarHealth() and mockGetConfig() in src/lib/api.ts. */

import { test, expect, type Page } from '@playwright/test';
import { waitForRouteReady } from './helpers';

const FAILED_MODEL = 'basee';

async function seedConfiguredModel(page: Page): Promise<void> {
  await page.addInitScript((model) => {
    (window as unknown as Record<string, unknown>).__SEED_CONFIG_VALUES__ = {
      'qa.asr.model': {
        key: 'qa.asr.model',
        effective: model,
        source: 'override',
        locked: false,
        overridden: true,
      },
    };
  }, FAILED_MODEL);
}

async function seedLoadFailure(page: Page): Promise<void> {
  await page.addInitScript((model) => {
    (window as unknown as Record<string, unknown>).__SEED_SIDECAR_HEALTH__ = {
      asrLoadFailedModel: model,
      /* Mock mode keeps Kokoro resident; see removeTtsPills(). */
      kokoroLoaded: false,
    };
  }, FAILED_MODEL);
}

/* Layout also mounts the notice banner whenever a TTS pill is on screen, and
   mock mode always has one (a local default engine). A Gemini default with
   nothing resident has none, so the load failure alone has to mount the banner.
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

/* `#/` is the books library.

   A hash change keeps the document, and with it the page-lifetime dismissal;
   page.reload() is the only thing here that should drop it. */
async function visit(page: Page, hash: string): Promise<void> {
  await page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
  await expect(page).toHaveURL(new RegExp(`${hash}$`));
  await waitForRouteReady(page);
}

const bannerRow = (page: Page) =>
  page.getByRole('alert').filter({ hasText: `"${FAILED_MODEL}"` });
const dismissButton = (page: Page) =>
  page.getByRole('button', { name: 'Dismiss Whisper model notice' });
const settingWarning = (page: Page) => page.getByTestId('knob-warning-qa.asr.model');
const settingInput = (page: Page) => page.locator('[aria-describedby~="knob-warning-qa.asr.model"]');

test('a failed Whisper load shows a dismissible banner row and a warning on the setting', async ({
  page,
}) => {
  await seedConfiguredModel(page);
  await seedLoadFailure(page);
  await page.goto('/#/');
  await waitForRouteReady(page);
  await removeTtsPills(page);

  await expect(bannerRow(page)).toBeVisible();

  await dismissButton(page).click();
  await expect(bannerRow(page)).toHaveCount(0);
  await visit(page, '#/advanced');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(/advanced/i);
  await visit(page, '#/');
  await expect(bannerRow(page)).toHaveCount(0);

  await page.reload();
  await waitForRouteReady(page);
  await expect(bannerRow(page)).toBeVisible();

  /* Dismiss again first: the setting's warning must not follow the banner's
     dismissal. */
  await dismissButton(page).click();
  await expect(bannerRow(page)).toHaveCount(0);
  await visit(page, '#/advanced');
  await expect(settingWarning(page)).toBeVisible();
  await expect(settingWarning(page)).toContainText(`"${FAILED_MODEL}"`);
  await expect(settingInput(page)).toHaveValue(FAILED_MODEL);
  await expect(bannerRow(page)).toHaveCount(0);
});

test('without a reported load failure there is no banner row and no setting warning', async ({
  page,
}) => {
  await seedConfiguredModel(page);
  await page.goto('/#/');
  await waitForRouteReady(page);
  /* Nothing on screen marks the first health poll as answered, so give the mock
     (80 ms) a generous margin before asserting absence. */
  await page.waitForTimeout(1_000);
  await expect(bannerRow(page)).toHaveCount(0);
  await expect(dismissButton(page)).toHaveCount(0);

  await visit(page, '#/advanced');
  await expect(page.getByText('Content-QA (Whisper) model', { exact: true })).toBeVisible();
  await expect(settingWarning(page)).toHaveCount(0);
  await expect(bannerRow(page)).toHaveCount(0);
});
