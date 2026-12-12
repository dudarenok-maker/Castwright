/* The A/B audition panel must not pan sideways at phone width. Its Waveform drew
   48 bars at a hard `min-w-[2px]` + 2px gaps (>= 190px), wider than the ~160px A/B
   card cell in the phone's two-column grid, so the player root scrolled ~58px at
   390px. jsdom does no layout, so this is measured in a real browser. Opened the
   way e2e/responsive/tablet-touch-targets.spec.ts does: Solway Bay -> Status pill
   -> revisions. */

import { test, expect } from '@playwright/test';

test.describe('revision-diff player — no horizontal overflow at phone width', () => {
  test('the A/B player fits a 390px viewport', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page
      .getByText(/Solway Bay/i)
      .first()
      .click({ timeout: 10_000 });
    await page.getByTestId('status-pill').click();
    await page
      .getByTestId('status-popover-revisions')
      .getByRole('button', { name: /\d+ revisions?/i })
      .click({ timeout: 10_000 });
    const player = page.getByTestId('revision-diff-player');
    await expect(player).toBeVisible({ timeout: 10_000 });

    const { scrollWidth, clientWidth } = await player.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(scrollWidth, 'player scrollWidth <= clientWidth').toBeLessThanOrEqual(clientWidth);
  });
});
