/* #6806 — a cover is a picture, so the plain one (a book with no cover
 * gradient) looks the same on both themes; and the darker light-theme shades of
 * the warning words read on the white card and on the dark one. jsdom resolves
 * no theme token, so this measures in a real engine. */

import { test, expect, type Browser, type Page } from '@playwright/test';
import { waitForRouteReady } from './helpers';
import { sample } from './contrast';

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
  const cover = page.getByTestId('listen-cover-art');
  const words = await cover.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return Array.from(el.querySelectorAll('h2, p, div > span')).map((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      return {
        name: (node.textContent ?? '').trim(),
        colour: getComputedStyle(node).color,
        x: (r.x - box.x) / box.width,
        y: (r.y - box.y) / box.height,
        w: r.width / box.width,
        h: r.height / box.height,
      };
    });
  });
  const hidden = await page.addStyleTag({
    content: '[data-testid="listen-cover-art"] * { color: transparent !important; }',
  });
  const png = await cover.screenshot();
  await hidden.evaluate((el) => (el as Element).remove());
  return page.evaluate(
    async ({ b64, words }) => {
      const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
      const img = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0);
      const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      const lum = ([r, g, b]: ArrayLike<number> & Iterable<number>) => {
        const lin = (c: number) => {
          const s = c / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      };
      const out: Record<string, number> = {};
      for (const word of words) {
        const data = ctx.getImageData(
          Math.ceil(word.x * img.width),
          Math.ceil(word.y * img.height),
          Math.max(1, Math.floor(word.w * img.width)),
          Math.max(1, Math.floor(word.h * img.height)),
        ).data;
        let worst = Infinity;
        for (let i = 0; i < data.length; i += 4) {
          const bg = [data[i], data[i + 1], data[i + 2]];
          /* The words are faded white, so composite over each pixel. */
          pixel.fillStyle = `rgb(${bg.join(',')})`;
          pixel.fillRect(0, 0, 1, 1);
          pixel.fillStyle = word.colour;
          pixel.fillRect(0, 0, 1, 1);
          const fg = pixel.getImageData(0, 0, 1, 1).data.slice(0, 3);
          const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
          worst = Math.min(worst, (hi + 0.05) / (lo + 0.05));
        }
        out[word.name] = Math.round(worst * 100) / 100;
      }
      return out;
    },
    { b64: png.toString('base64'), words },
  );
}

test('#6806 — the plain cover looks the same on the light and the dark theme', async ({
  browser,
}) => {
  test.slow();
  const backgrounds: string[] = [];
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
    console.log(`plain cover, ${theme}: ${JSON.stringify(await coverWords(page))}`);
    await page.context().close();
  }
  expect(backgrounds[0]).toContain('linear-gradient');
  expect(backgrounds[1]).toBe(backgrounds[0]);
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
    await page.evaluate((classes) => {
      const card = document.createElement('div');
      card.className = 'bg-white';
      for (const cls of classes) {
        const word = card.appendChild(document.createElement('span'));
        word.className = cls;
        word.dataset.shade = cls;
        word.textContent = cls;
      }
      document.body.appendChild(card);
    }, SHADES.map(([cls]) => cls));
    for (const [cls, floor] of SHADES) {
      const s = await sample(page.locator(`[data-shade="${cls}"]`));
      console.log(`${theme} ${cls} ${JSON.stringify(s)}`);
      expect.soft(s.ratio, `${cls}: ${s.fg} on ${s.bg}`).toBeGreaterThanOrEqual(floor);
    }
    await page.context().close();
  });
}
