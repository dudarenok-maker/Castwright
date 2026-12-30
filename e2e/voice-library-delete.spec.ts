import { test, expect, type Locator, type Page } from '@playwright/test';
import { waitForRouteReady } from './helpers';
/* The window must show the mock's own answer, so the names come from the fixture
   (its only import is a type). */
import { MOCK_VOICE_LIBRARY_USAGE } from '../src/mocks/voice-library';

/**
 * #6857 — Delete on a My voices card.
 *
 * Why browser-level: the window must take the focus, fit a phone, and leave the
 * card's button row inside the card. jsdom has no layout and no Tab order.
 *
 * Mock fixtures: `lib-used` is in use (the delete asks with a list), `lib-stale`
 * is not. Each test loads the app afresh, which resets the mock library.
 */

const USED = 'lib-used';
const UNUSED = 'lib-stale';

async function openMyVoices(page: Page) {
  await page.goto('/#/voices');
  await waitForRouteReady(page);
  await page.getByRole('button', { name: 'My voices', exact: true }).click();
  await expect(page.getByTestId(`voice-library-card-${USED}`)).toBeVisible({ timeout: 20_000 });
}

/** Presses Tab until `target` has the focus. */
async function tabTo(page: Page, target: Locator) {
  for (let presses = 0; presses < 200; presses++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error('Tab never reached the control');
}

test.describe('My voices card → Delete', () => {
  /* The voices route is a large lazy chunk; a cold load under parallel workers
     can pass the 30 s default. */
  test.describe.configure({ timeout: 90_000 });

  test('lists who uses a voice, keeps it on "Keep voice", and deletes on the second yes', async ({
    page,
  }) => {
    await openMyVoices(page);
    const card = page.getByTestId(`voice-library-card-${USED}`);
    const dialog = page.getByTestId('delete-voice-dialog');
    const confirm = dialog.getByTestId('delete-voice-confirm');
    const askForTheList = async () => {
      await page.getByTestId(`voice-library-delete-${USED}`).click();
      await expect(dialog).toBeVisible();
      await confirm.click();
      for (const use of MOCK_VOICE_LIBRARY_USAGE) {
        await expect(dialog.getByRole('heading', { name: use.bookTitle })).toBeVisible();
        await expect(dialog.getByRole('listitem').filter({ hasText: use.characterName })).toHaveCount(
          1,
        );
      }
    };

    await askForTheList();
    await dialog.getByRole('button', { name: 'Keep voice' }).click();
    await expect(dialog).toBeHidden();
    await expect(card).toBeVisible();

    await askForTheList();
    await confirm.click();
    await expect(dialog).toBeHidden();
    await expect(card).toHaveCount(0);
  });

  test('deletes a voice nobody uses by keyboard only', async ({ page }) => {
    await page.goto('/#/voices');
    await waitForRouteReady(page);
    const tab = page.getByRole('button', { name: 'My voices', exact: true });
    await expect(tab).toBeVisible({ timeout: 20_000 });
    await tabTo(page, tab);
    await page.keyboard.press('Enter');

    const card = page.getByTestId(`voice-library-card-${UNUSED}`);
    await expect(card).toBeVisible();
    await tabTo(page, page.getByTestId(`voice-library-delete-${UNUSED}`));
    await page.keyboard.press('Enter');

    const dialog = page.getByTestId('delete-voice-dialog');
    await expect(dialog).toBeFocused();
    await tabTo(page, dialog.getByTestId('delete-voice-confirm'));
    await page.keyboard.press('Enter');

    await expect(dialog).toBeHidden();
    await expect(card).toHaveCount(0);
    /* The button it came from is gone, so the section takes the focus. */
    await expect(page.getByTestId('my-voices-section')).toBeFocused();
  });
});

test.describe('My voices card → Delete on a phone (390 x 844, touch)', () => {
  test.describe.configure({ timeout: 90_000 });
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  /** The window and each of its buttons are wholly on screen, and a finger can hit them. */
  async function expectWindowFits(page: Page) {
    const viewport = page.viewportSize()!;
    const dialog = page.getByTestId('delete-voice-dialog');
    const buttons = await dialog.getByRole('button').all();
    expect(buttons).toHaveLength(3); // Close, Cancel or Keep voice, Delete voice
    for (const part of [dialog, ...buttons]) {
      /* Polled: the window fades in. */
      await expect(async () => {
        const box = (await part.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5);
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5);
        if (part !== dialog) expect(box.height).toBeGreaterThanOrEqual(43.5);
      }).toPass({ timeout: 5_000 });
    }
  }

  test('keeps the window on screen and the card buttons inside their cards', async ({ page }) => {
    await openMyVoices(page);
    expect(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches)).toBe(true);

    const cards = await page.locator('[data-testid^="voice-library-card-"]').all();
    expect(cards.length).toBeGreaterThan(1);
    for (const card of cards) {
      const outer = (await card.boundingBox())!;
      const remove = card.locator('[data-testid^="voice-library-delete-"]');
      const row = remove.locator('..');
      expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      for (const button of await row.getByRole('button').all()) {
        const box = (await button.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(outer.x);
        expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width + 0.5);
      }
      expect((await remove.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    }

    await page.getByTestId(`voice-library-delete-${USED}`).click();
    await expectWindowFits(page);
    await page.getByTestId('delete-voice-confirm').click();
    await expect(page.getByRole('button', { name: 'Keep voice' })).toBeVisible();
    await expectWindowFits(page);
  });
});
