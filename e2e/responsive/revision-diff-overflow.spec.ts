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

    // The cards stack in one column (grid-cols-1 below sm), which is what lets two
    // 190px bar rows fit; and the bars themselves must not have collapsed to 0px.
    const cards = player.locator('section').first().locator(':scope > div');
    await expect(cards).toHaveCount(2);
    const [a, b] = await cards.evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, bottom: r.bottom, right: r.right };
      }),
    );
    expect(b.x, 'A and B share a left edge (one column)').toBeCloseTo(a.x, 0);
    expect(b.y, 'B sits below A').toBeGreaterThanOrEqual(a.bottom - 0.5);

    for (const card of [cards.nth(0), cards.nth(1)]) {
      const bars = await card
        .locator('span.flex-1')
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
      expect(bars.length).toBeGreaterThan(0);
      for (const w of bars) expect(w, 'A/B waveform bar width').toBeGreaterThan(0);
      // the card's last child (the duration) stays inside the card
      const inside = await card.evaluate((el) => {
        const last = el.querySelector('.tabular-nums.ml-auto') as HTMLElement | null;
        return last ? last.getBoundingClientRect().right <= el.getBoundingClientRect().right : false;
      });
      expect(inside, 'duration stays inside its card').toBe(true);

      // the play button keeps its 48px circle (>= the 44px touch-target floor)
      const play = await card
        .getByRole('button', { name: /^(Play|Pause) /i })
        .first()
        .boundingBox();
      expect(play!.width, 'play button width').toBeGreaterThanOrEqual(44);
      expect(play!.height, 'play button height').toBeGreaterThanOrEqual(44);
    }
  });
});
