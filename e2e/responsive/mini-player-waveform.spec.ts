/* The mini-player's waveform bars must stay visible (width > 0) at every viewport.
   The bar row sits in a `flex-1` scrubber inside a middle column that is 0-123px
   wide below ~1330px; the bars' `min-w-[2px]` is what keeps the row's min-content
   (and so the bars and the amber QA marks) from collapsing to nothing. jsdom does
   no layout, so this is measured in a real browser. Same setup as
   e2e/mini-player-features.spec.ts: Solway Bay listen view -> Play from the start. */

import { test, expect } from '@playwright/test';

for (const width of [390, 834, 1024]) {
  test.describe(`mini-player waveform @ ${width}px`, () => {
    test('every bar has a non-zero width and stays clear of the controls to its right', async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/#/books/sb/listen');
      await expect(page.getByRole('heading', { name: /Solway Bay/i, level: 1 })).toBeVisible({
        timeout: 10_000,
      });
      const play = page.getByRole('button', { name: /Play from the start/i });
      await expect(play).toBeEnabled({ timeout: 5_000 });
      await play.click();

      const scrubber = page.getByTestId('mini-player-scrubber');
      await expect(scrubber).toBeVisible({ timeout: 5_000 });
      const widths = await scrubber.locator('span.flex-1').evaluateAll((els) =>
        els.map((el) => el.getBoundingClientRect().width),
      );
      expect(widths.length).toBeGreaterThan(0);
      for (const w of widths) expect(w).toBeGreaterThan(0);

      // The scrubber's column is narrower than the 190px bar row below ~1330px, so the
      // bars spill over the controls to its right (rate / QA / duration) unless the
      // column clips them. It must clip, and must itself end before the speed toggle.
      const column = scrubber.locator('xpath=..');
      const overflowX = await column.evaluate((el) => getComputedStyle(el).overflowX);
      expect(overflowX, 'column clips its overflowing bars').not.toBe('visible');
      const colBox = await column.boundingBox();
      const speed = await page.getByTestId('mini-player-speed-toggle').boundingBox();
      expect(colBox!.x + colBox!.width, 'column ends before the speed toggle').toBeLessThanOrEqual(
        speed!.x + 0.5,
      );
    });
  });
}
