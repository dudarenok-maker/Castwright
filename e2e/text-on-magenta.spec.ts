/* #6806 — text on a magenta, purple or peach fill stays readable on the dark
 * theme, where the first two fills turn light. jsdom resolves no theme token,
 * so this measures computed colours in a real engine. */

import { test, expect, type Locator, type Page } from '@playwright/test';
import { waitForRouteReady } from './helpers';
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

/* #6806 — peach keeps its colour on both themes, so what sits on it must not
 * follow the theme. Measured in all four modes; the light theme's button text is
 * pinned to the colour it had. */
const LIGHT_PEACH_TEXT = 'rgb(15,14,13)';

/* Past the `transition-colors` fade. */
async function settled(page: Page, target: Locator) {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(500);
  return sample(target);
}

for (const theme of ['light', 'dark'] as const) {
  test(`#6806 — text and ticks on a peach fill are readable on the ${theme} theme`, async ({
    context,
    page,
  }) => {
    await context.addInitScript((theme) => {
      window.localStorage.setItem(
        'persist:ui',
        JSON.stringify({ themeOverride: JSON.stringify(theme) }),
      );
    }, theme);
    await page.goto('/#/books/ns/cast');
    await waitForRouteReady(page);
    const html = page.locator('html');
    await expect(html).toHaveAttribute('data-theme', theme);

    /* The row's select box; clicking the drawn square toggles it. */
    const box = page.locator('[data-testid^="cast-row-"] span.w-5.rounded-md').first();
    await box.click();
    const tick = box.locator('svg');
    await expect(tick).toBeVisible();

    /* Stopping the preloaded voice engine leaves its peach "Load model" button. */
    await page.getByTestId('status-pill').click();
    const engine = page.getByTestId('status-popover').getByRole('group', { name: /^Kokoro/i });
    await engine.getByRole('button', { name: /^stop \(voice engine\)$/i }).click();
    const button = engine.getByRole('button', { name: /^load model \(voice engine\)$/i });
    await expect(button).toHaveClass(/(^| )bg-peach( |$)/);

    for (const contrast of ['normal', 'high'] as const) {
      if (contrast === 'high') await html.evaluate((el) => el.setAttribute('data-contrast', 'high'));
      const text = await settled(page, button);
      const mark = await settled(page, tick);
      console.log(`${theme} ${contrast} button=${JSON.stringify(text)} tick=${JSON.stringify(mark)}`);
      expect.soft(text.ratio, `button text, ${contrast}`).toBeGreaterThanOrEqual(AA);
      expect.soft(mark.ratio, `row tick, ${contrast}`).toBeGreaterThanOrEqual(3);
      if (theme === 'light' && contrast === 'normal') expect.soft(text.fg).toBe(LIGHT_PEACH_TEXT);
    }
  });
}
