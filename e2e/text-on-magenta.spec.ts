/* #6806 — text on a magenta, purple or peach fill stays readable on the dark
 * theme, where the first two fills turn light. jsdom resolves no theme token,
 * so this measures computed colours in a real engine. */

import {
  test,
  expect,
  devices,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { goToConfirm, waitForRouteReady } from './helpers';
import { sample, worstUnder } from './contrast';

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
      if (contrast === 'high')
        await html.evaluate((el) => el.setAttribute('data-contrast', 'high'));
      const text = await settled(page, button);
      const mark = await settled(page, tick);
      console.log(
        `${theme} ${contrast} button=${JSON.stringify(text)} tick=${JSON.stringify(mark)}`,
      );
      expect.soft(text.ratio, `button text, ${contrast}`).toBeGreaterThanOrEqual(AA);
      expect.soft(mark.ratio, `row tick, ${contrast}`).toBeGreaterThanOrEqual(3);
      if (theme === 'light' && contrast === 'normal') expect.soft(text.fg).toBe(LIGHT_PEACH_TEXT);
    }
  });
}

/* #6806 — what the class sweep missed: inline fills, fills on a parent or a
 * child, and hover states. Every case is measured in all four modes. */
async function openIn(context: BrowserContext, page: Page, theme: 'light' | 'dark', url: string) {
  await context.addInitScript((theme) => {
    window.localStorage.setItem(
      'persist:ui',
      JSON.stringify({ themeOverride: JSON.stringify(theme) }),
    );
  }, theme);
  await page.goto(url);
  await waitForRouteReady(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function inBothContrasts(page: Page, measure: (contrast: string) => Promise<void>) {
  const html = page.locator('html');
  for (const contrast of ['normal', 'high']) {
    if (contrast === 'high') await html.evaluate((el) => el.setAttribute('data-contrast', 'high'));
    await measure(contrast);
  }
  await html.evaluate((el) => el.removeAttribute('data-contrast'));
}

/* Past a `transition-colors` or `transition-opacity` fade. */
const faded = (page: Page) => page.waitForTimeout(500);

function check(label: string, ratio: number, floor: number) {
  console.log(`${label}: ${ratio}`);
  expect.soft(ratio, label).toBeGreaterThanOrEqual(floor);
}

type Store = {
  getState: () => {
    chapters: { chapters: { state: string }[] };
    bookMeta: { saved: Record<string, unknown> };
    exports: { byBookId: Record<string, unknown> };
  };
  dispatch: (action: { type: string; payload: unknown }) => void;
};

/* The page's own reads replace the slices a test seeds, so wait them out. */
async function bookRead(page: Page, bookId: string) {
  await page.waitForFunction(
    (id) => !!(window as unknown as { __store__: Store }).__store__.getState().bookMeta.saved[id],
    bookId,
  );
}

for (const theme of ['light', 'dark'] as const) {
  test(`#6806 — the swatch play icon and the assign Cancel button, ${theme}`, async ({
    context,
    page,
  }) => {
    test.slow();
    await openIn(context, page, theme, '/#/books/ns/cast');
    /* `button`, not the role: a voice card's accessible name starts the same. */
    const swatches = page
      .locator('button[aria-label^="Play sample for"]')
      .filter({ visible: true });
    await expect(swatches.first()).toBeVisible();
    const shown = Math.min(5, await swatches.count());
    await inBothContrasts(page, async (contrast) => {
      for (let i = 0; i < shown; i++) {
        await swatches.nth(i).hover();
        const icon = swatches.nth(i).locator('svg.text-white');
        await expect(icon.locator('..')).toHaveCSS('opacity', '1');
        check(`${theme} ${contrast} swatch ${i}`, await worstUnder(icon), 3);
      }
    });

    await page
      .getByRole('button', { name: /^Assign .* to a character$/ })
      .first()
      .click();
    const cancel = page.getByTestId('tap-assign-banner').getByRole('button', { name: 'Cancel' });
    await inBothContrasts(page, async (contrast) => {
      await page.mouse.move(0, 0);
      await faded(page);
      check(`${theme} ${contrast} cancel rest`, (await sample(cancel)).ratio, AA);
      await cancel.hover();
      await faded(page);
      check(`${theme} ${contrast} cancel hover`, (await sample(cancel)).ratio, AA);
    });
  });

  test(`#6806 — listen view badges, tiles and the failed word, ${theme}`, async ({
    context,
    page,
  }) => {
    await openIn(context, page, theme, '/#/books/sb/listen');
    const badge = page.getByText('M4A', { exact: true }).first();
    await expect(badge).toBeVisible();
    const tile = page.getByTestId('listener-app-bookplayer').getByText('BP', { exact: true });
    await bookRead(page, 'sb');
    /* No mock chapter has failed, so fail the first one. */
    await page.evaluate(() => {
      const store = (window as unknown as { __store__: Store }).__store__;
      const [first, ...rest] = store.getState().chapters.chapters;
      store.dispatch({
        type: 'chapters/setChapters',
        payload: [{ ...first, state: 'failed', audioRenderedAt: undefined }, ...rest],
      });
    });
    const failed = page
      .getByText('Failed', { exact: true })
      .and(page.locator('.tabular-nums > span'));
    await expect(failed).toBeVisible();
    await inBothContrasts(page, async (contrast) => {
      check(`${theme} ${contrast} M4A badge`, (await sample(badge)).ratio, AA);
      check(`${theme} ${contrast} BookPlayer tile`, await worstUnder(tile), AA);
      await failed.hover();
      await faded(page);
      check(`${theme} ${contrast} failed on hovered row`, (await sample(failed)).ratio, AA);
    });

    /* The export queue's rows darken on hover too. The queue's read of past
       exports replaces the list, so it goes first. */
    await page.waitForFunction(
      () => !!(window as unknown as { __store__: Store }).__store__.getState().exports.byBookId.sb,
    );
    await page.evaluate(() => {
      (window as unknown as { __store__: Store }).__store__.dispatch({
        type: 'exports/exportStarted',
        payload: {
          id: 'failed-6806',
          bookId: 'sb',
          filename: 'failed-6806.m4b',
          format: 'm4b',
          destination: 'download',
          status: 'failed',
          errorReason: 'Disk full 6806',
          createdAt: new Date().toISOString(),
        },
      });
    });
    const reason = page.getByText('Disk full 6806');
    const status = reason.locator('xpath=../..').getByText('Failed', { exact: true });
    await inBothContrasts(page, async (contrast) => {
      await reason.hover();
      await faded(page);
      check(`${theme} ${contrast} export error on hovered row`, (await sample(reason)).ratio, AA);
      check(`${theme} ${contrast} export "Failed" on hovered row`, (await sample(status)).ratio, AA);
    });
  });

  test(`#6806 — the "Voice tuned" icon, ${theme}`, async ({ context, page }) => {
    await openIn(context, page, theme, '/#/books/ns/log');
    await bookRead(page, 'ns');
    await page.evaluate(() => {
      (window as unknown as { __store__: Store }).__store__.dispatch({
        type: 'changeLog/appendLogEvent',
        payload: {
          id: 'tuned-6806',
          type: 'voice_tune',
          title: 'Tuned for 6806',
          note: 'note',
          ts: 'Just now',
          date: 'today',
          at: new Date().toISOString(),
          actor: 'user',
        },
      });
    });
    const row = page
      .getByText('Tuned for 6806')
      .locator('xpath=ancestor::*[contains(@class,"grid")][1]');
    const icon = row.locator('span.rounded-full').first();
    await expect(icon).toBeVisible();
    await inBothContrasts(page, async (contrast) => {
      check(`${theme} ${contrast} voice tuned`, (await sample(icon)).ratio, 3);
    });
  });

  test(`#6806 — the play icon on a rail card with no cover, ${theme}`, async ({
    context,
    page,
  }) => {
    await context.addInitScript(() => {
      (window as unknown as { __SEED_CONTINUE__: unknown }).__SEED_CONTINUE__ = [
        {
          bookId: 'no-cover-6806',
          title: 'No cover',
          chapterId: 1,
          currentSec: 10,
          remainingSec: 600,
          completionPct: 0.1,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ];
    });
    await openIn(context, page, theme, '/');
    const card = page.getByRole('button', { name: 'Continue listening to No cover' });
    const icon = card.locator('svg.text-white');
    await expect(icon).toBeVisible();
    await inBothContrasts(page, async (contrast) => {
      await page.mouse.move(0, 0);
      await faded(page);
      check(`${theme} ${contrast} rail rest`, await worstUnder(icon), 3);
      await card.hover();
      await faded(page);
      check(`${theme} ${contrast} rail hover`, await worstUnder(icon), 3);
    });
  });
}

/* #6840 — a button inside a card takes its own Enter; the card's handler used
 * to take it and open the profile. */
test('#6840 — "Generate fresh" is picked from the keyboard', async ({ page }) => {
  await goToConfirm(page);
  const tile = page.getByRole('button', { name: /Generate fresh/ }).first();
  await expect(tile).not.toHaveClass(/(^| )border-peach( |$)/);
  await tile.focus();
  await page.keyboard.press('Enter');
  await expect(tile).toHaveClass(/(^| )border-peach( |$)/);
  await expect(page.getByRole('dialog', { name: / profile$/ })).toHaveCount(0);
});

/* #6840 — two more controls the keyboard could not work. */
async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error('Tab never reached the control');
}

test('#6840 — a voice is picked for compare from the keyboard', async ({ page }) => {
  await page.goto('/#/voices');
  await waitForRouteReady(page);
  const box = page.getByLabel(/^(Select voice for compare|Deselect voice)$/).first();
  await tabTo(page, box);
  await expect(box).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Enter');
  await expect(box).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Space');
  await expect(box).toHaveAttribute('aria-pressed', 'false');
});

test('#6840 — the file picker opens from the keyboard', async ({ page }) => {
  await page.goto('/#/new');
  await waitForRouteReady(page);
  await tabTo(page, page.getByTestId('dropzone'));
  for (const key of ['Enter', 'Space']) {
    const picker = page.waitForEvent('filechooser', { timeout: 3000 });
    await page.keyboard.press(key);
    await picker;
  }
});

/* The select boxes keep their 20px look and take a 44px finger target. */
async function touchPage(browser: Browser, url: string, viewport?: { width: number; height: number }) {
  const context = await browser.newContext({ ...devices['Pixel 7'], ...(viewport && { viewport }) });
  const page = await context.newPage();
  await page.goto(url);
  await waitForRouteReady(page);
  return { context, page };
}

/* Taps 10px under the visible box, after checking the target covers no other
 * control of the card or row around it. */
async function tapBelow(page: Page, box: Locator, around: string) {
  await box.scrollIntoViewIfNeeded();
  const target = (await box.boundingBox())!;
  expect(target.width).toBeGreaterThanOrEqual(44);
  expect(target.height).toBeGreaterThanOrEqual(44);
  const covered = await box.evaluate((el, around) => {
    const mine = el.getBoundingClientRect();
    return Array.from(el.closest(around)!.querySelectorAll('button, [role="button"], a, input'))
      .filter((other) => other !== el)
      .filter((other) => {
        const r = other.getBoundingClientRect();
        return (
          Math.min(mine.right, r.right) - Math.max(mine.left, r.left) > 0.5 &&
          Math.min(mine.bottom, r.bottom) - Math.max(mine.top, r.top) > 0.5
        );
      })
      .map((other) => other.outerHTML.slice(0, 120));
  }, around);
  expect(covered).toEqual([]);
  const mark = (await box.locator('span').boundingBox())!;
  await page.touchscreen.tap(mark.x + mark.width / 2, mark.y + mark.height + 10);
}

test('#6840 — a tap under the compare box selects the voice', async ({ browser }) => {
  const { context, page } = await touchPage(browser, '/#/voices');
  const box = page
    .getByLabel(/^(Select voice for compare|Deselect voice)$/)
    .filter({ visible: true })
    .first();
  await tapBelow(page, box, '[role="button"]');
  await expect(box).toHaveAttribute('aria-pressed', 'true');
  expect(new URL(page.url()).hash).toBe('#/voices');
  await context.close();
});

test('#6840 — a tap under the Cast select box on a tablet selects the row', async ({ browser }) => {
  const { context, page } = await touchPage(browser, '/#/books/ns/cast', {
    width: 1024,
    height: 768,
  });
  const box = page
    .locator('[data-testid^="cast-row-"]')
    .first()
    .getByRole('button', { name: /^(Select|Deselect) / });
  const url = page.url();
  await tapBelow(page, box, '[data-testid^="cast-row-"]');
  await expect(box).toHaveAttribute('aria-pressed', 'true');
  expect(page.url()).toBe(url);
  await context.close();
});
