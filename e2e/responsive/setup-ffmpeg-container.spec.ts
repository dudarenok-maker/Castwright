import { test, expect } from '@playwright/test';

/* Plan 307 task 8 (#433) — the setup wizard's ffmpeg step inside a container,
 * on desktop and phone. `mock-container` makes the mock report a container with
 * no ffmpeg; the install routes are raw fetch(), so they are stubbed here. */
test('a container installs ffmpeg from the wizard', async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('mock-container', 'true'));

  const job = { id: '1', step: null, error: null, startedAt: 0, updatedAt: 0 };
  await page.route('**/api/ffmpeg/install', (route) =>
    route.fulfill({ status: 202, json: { ...job, status: 'detecting' } }),
  );
  let polls = 0;
  await page.route('**/api/ffmpeg/install/1', async (route) => {
    polls += 1;
    if (polls < 3) {
      await route.fulfill({
        json: { ...job, status: 'installing', step: 'Downloading ffmpeg… 40%' },
      });
      return;
    }
    await page.evaluate(() => sessionStorage.setItem('mock-ffmpeg-fixed', 'true'));
    await route.fulfill({ json: { ...job, status: 'installed' } });
  });

  await page.goto('/#/?setup=notready');
  await page.getByRole('button', { name: /^next$/i }).click();

  const missing = page.getByTestId('step-ffmpeg-missing');
  await expect(missing).toBeVisible();
  await expect(missing.getByText(/winget|brew |apt install/)).toHaveCount(0);
  /* No sideways scroll at phone width. */
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);

  await missing.getByRole('button', { name: /^install ffmpeg$/i }).click();
  await expect(page.getByText('Downloading ffmpeg… 40%')).toBeVisible();
  await expect(page.getByTestId('step-ffmpeg-ready')).toBeVisible();
});
