/* #6319 — the "Whisper needs its graphics card library" line. Mock mode answers
   api.getSidecarHealth() and api.installWhisper() in-process, so the status is
   seeded through the window global the two mocks share. */

import { test, expect } from '@playwright/test';
import { waitForRouteReady } from './helpers';

test('Download starts the install and the line changes to installing', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__SEED_SIDECAR_HEALTH__ = {
      whisperGpu: { status: 'missing', message: 'Whisper needs one more download.' },
    };
  });
  await page.goto('/#/');
  await waitForRouteReady(page);

  await expect(page.getByText('Whisper needs one more download.')).toBeVisible();
  await page.getByRole('button', { name: 'Download', exact: true }).click();
  await expect(
    page.getByText('Downloading what Whisper needs to run on the graphics card'),
  ).toBeVisible();
});
