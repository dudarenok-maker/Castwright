import { test, expect } from '@playwright/test';

/* #6170 — the "Kokoro is on the CPU" banner. Mock mode is in-process, so
   page.route cannot intercept /api/info; `mock-kokoro-cpu-reason` in
   sessionStorage makes the mock report a reason. */
test('the banner opens the Model Manager and Dismiss survives a reload', async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('mock-kokoro-cpu-reason', 'not-installed'));
  await page.goto('/');

  const banner = page.getByTestId('kokoro-cpu-banner');
  await expect(banner).toContainText('its GPU support is not installed');

  await banner.getByRole('link', { name: 'Model Manager' }).click();
  await expect(page).toHaveURL(/#\/models/);
  await expect(page.getByTestId('model-inventory')).toBeVisible();

  await banner.getByRole('button', { name: 'Dismiss' }).click();
  await expect(banner).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId('model-inventory')).toBeVisible();
  /* The inventory can render before the first /api/info answers, and nothing on
     the page says that it has, so wait out the mock's delay. */
  await page.waitForTimeout(1_000);
  await expect(banner).toHaveCount(0);
});
