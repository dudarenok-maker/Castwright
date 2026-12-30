/* #6806 — text on a magenta or purple fill stays readable on the dark theme,
 * where both fills turn light. jsdom resolves no theme token, so this measures
 * computed colours in a real engine. */

import { test, expect, type Locator } from '@playwright/test';
import { sample } from './contrast';

const AA = 4.5;

async function expectReadable(target: Locator) {
  /* The fill fades in (`transition-colors`), so poll until it has settled. */
  await expect
    .poll(async () => (await sample(target)).ratio, { message: 'text contrast' })
    .toBeGreaterThanOrEqual(AA);
}

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    window.localStorage.setItem(
      'persist:ui',
      JSON.stringify({ themeOverride: JSON.stringify('dark') }),
    );
  });
});

test('#6806 — a pressed library filter is readable on its purple fill', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const chip = page.getByTestId('tag-filter-chip-series-1');
  await chip.click();
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await page.mouse.move(0, 0);
  await expectReadable(chip);
});

test('#6806 — a series "Rebaseline" button is readable on its magenta fill', async ({ page }) => {
  await page.goto('/#/voices');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const button = page.locator('[data-testid^="rebaseline-series-"]').first();
  await expect(button).toBeVisible();
  await expect(button).toHaveClass(/(^| )bg-magenta( |$)/);
  await expectReadable(button);
});
