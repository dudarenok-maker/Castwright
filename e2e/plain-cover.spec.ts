/* #6806 — a cover is a picture, so the plain one (a book with no cover
 * gradient) looks the same on both themes; and the darker light-theme shades of
 * the warning words read on the white card and on the dark one. jsdom resolves
 * no theme token, so this measures in a real engine. */

import { test, expect, type Browser, type Page } from '@playwright/test';
import { waitForRouteReady } from './helpers';
import { sample, worstUnder } from './contrast';

async function open(browser: Browser, theme: 'light' | 'dark', url: string) {
  const context = await browser.newContext();
  await context.addInitScript((theme) => {
    window.localStorage.setItem(
      'persist:ui',
      JSON.stringify({ themeOverride: JSON.stringify(theme) }),
    );
  }, theme);
  const page = await context.newPage();
  await page.goto(url);
  await waitForRouteReady(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  return page;
}

/** Worst contrast under each word of the cover, over the pixels drawn there. */
async function coverWords(page: Page): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const word of await page
    .getByTestId('listen-cover-art')
    .locator('h2, p, div > span')
    .all()) {
    out[(await word.textContent())!.trim()] = await worstUnder(word);
  }
  return out;
}

test('#6806 — the plain cover looks the same on the light and the dark theme', async ({
  browser,
}) => {
  test.slow();
  const backgrounds: string[] = [];
  const words: Record<string, number>[] = [];
  let title = '';
  for (const theme of ['light', 'dark'] as const) {
    const page = await open(browser, theme, '/#/books/sb/listen');
    const cover = page.getByTestId('listen-cover-art');
    await expect(cover).toBeVisible();
    /* Every mock book has cover colours, so draw this one as a book without. */
    await cover.evaluate((el) => {
      el.removeAttribute('style');
      el.classList.add('bg-gradient-cta');
    });
    backgrounds.push(await cover.evaluate((el) => getComputedStyle(el).backgroundImage));
    await expect(cover.getByRole('heading')).toHaveCSS('color', 'rgb(255, 255, 255)');
    title = (await cover.getByRole('heading').textContent())!.trim();
    words.push(await coverWords(page));
    console.log(`plain cover, ${theme}: ${JSON.stringify(words.at(-1))}`);
    await page.context().close();
  }
  expect(backgrounds[0]).toContain('linear-gradient');
  expect(backgrounds[1]).toBe(backgrounds[0]);
  expect(words[1]).toEqual(words[0]);
  /* "A novel" and the running-time line are below 4.5:1: an open owner decision. */
  expect(words[0]['Audiobook']).toBeGreaterThanOrEqual(4.5);
  expect(words[0][title]).toBeGreaterThanOrEqual(4.5);
});

/* The `/70` one is a dismiss icon, so it needs 3:1; the others are words. */
const SHADES = [
  ['text-amber-700', 4.5],
  ['text-green-700', 4.5],
  ['text-rose-600', 4.5],
  ['text-amber-700/70', 3],
] as const;

for (const theme of ['light', 'dark'] as const) {
  test(`#6806 — the warning shades read on the ${theme} card`, async ({ browser }) => {
    const page = await open(browser, theme, '/');
    await page.evaluate(
      (classes) => {
        const card = document.createElement('div');
        card.className = 'bg-white';
        for (const cls of classes) {
          const word = card.appendChild(document.createElement('span'));
          word.className = cls;
          word.dataset.shade = cls;
          word.textContent = cls;
        }
        document.body.appendChild(card);
      },
      SHADES.map(([cls]) => cls),
    );
    for (const [cls, floor] of SHADES) {
      const s = await sample(page.locator(`[data-shade="${cls}"]`));
      console.log(`${theme} ${cls} ${JSON.stringify(s)}`);
      expect.soft(s.ratio, `${cls}: ${s.fg} on ${s.bg}`).toBeGreaterThanOrEqual(floor);
    }
    await page.context().close();
  });
}
