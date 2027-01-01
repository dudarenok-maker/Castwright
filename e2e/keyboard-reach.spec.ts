/* The Help menu takes the focus when it opens (#7051), and the "Assign selection to" names and the
   tag suggestions answer the keyboard (#7057). jsdom focuses hidden elements and has no Tab order,
   so this needs a browser. */

import { test, expect, type Locator, type Page } from '@playwright/test';
import {
  confirmCastAndReachManuscript,
  goToConfirm,
  openChapter3,
  waitForListenViewReady,
} from './helpers';

async function tabTo(page: Page, target: Locator, key: 'Tab' | 'Shift+Tab' = 'Tab') {
  await expect(target).toBeVisible();
  for (let i = 0; i < 300; i++) {
    await page.keyboard.press(key);
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error('Tab never reached the target');
}

test.describe('Help menu', () => {
  /* Serial: the listen view's audio flakes under parallel workers (as listen-playback.spec.ts). */
  test.describe.configure({ mode: 'serial' });

  async function playChapter(page: Page) {
    await page.goto('/#/books/sb/listen');
    await waitForListenViewReady(page, /Solway Bay/i);
    await page.getByRole('button', { name: /Play from the start/i }).click();
    const audio = page.locator('audio');
    await expect(audio).toHaveJSProperty('paused', false, { timeout: 5_000 });
    return audio;
  }

  const help = (page: Page) => page.getByTestId('topbar-help');
  const entry = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true });

  test('opened with the keyboard: the first entry has the focus and Space presses it', async ({
    page,
  }) => {
    test.slow(); // many Tab presses
    const audio = await playChapter(page);
    await tabTo(page, help(page), 'Shift+Tab');
    await page.keyboard.press('Space');
    await expect(entry(page, 'Help')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(help(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(entry(page, 'Help')).toBeFocused();
    await page.keyboard.press('Space');
    await expect(page).toHaveURL(/#\/help$/);
    await expect(audio).toHaveJSProperty('paused', false);
  });

  test('opened with the mouse: after Escape, Space plays and pauses and opens nothing', async ({
    page,
  }) => {
    const audio = await playChapter(page);
    await help(page).click();
    await expect(entry(page, 'Help')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(help(page)).toBeFocused();
    await page.keyboard.press('Space');
    await expect(audio).toHaveJSProperty('paused', true);
    await page.keyboard.press('Space');
    await expect(audio).toHaveJSProperty('paused', false);
    await expect(page.getByRole('menu', { name: 'Help menu' })).toBeHidden();
  });

  test('a resize does not take the focus back to the first entry', async ({ page }) => {
    await page.goto('/#/');
    await help(page).click();
    await expect(entry(page, 'Help')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(entry(page, 'Take the tour')).toBeFocused();
    const before = await page.getByRole('menu', { name: 'Help menu' }).boundingBox();
    await page.setViewportSize({ width: 1400, height: 720 });
    await expect
      .poll(async () => (await page.getByRole('menu', { name: 'Help menu' }).boundingBox())?.x)
      .not.toBe(before?.x);
    await expect(entry(page, 'Take the tour')).toBeFocused();
  });
});

test.describe('"Assign selection to"', () => {
  type State = {
    manuscript: { sentences: { id: number; chapterId: number; characterId: string }[] };
    changeLog: { events: { type: string; note: string }[] };
  };

  const snapshot = (page: Page) =>
    page.evaluate(() => {
      const s = (window as unknown as { __store__: { getState: () => State } }).__store__.getState();
      return {
        pieces: s.manuscript.sentences.filter((x) => x.chapterId === 3).length,
        note: s.changeLog.events.find((e) => e.type === 'boundary_move')?.note,
      };
    });

  /* Selects part of a line, so that assigning it splits the line: a second assignment would
     show as a second move. */
  async function selectPart(page: Page) {
    await goToConfirm(page);
    await confirmCastAndReachManuscript(page);
    await openChapter3(page);
    const line = page.locator('[data-sentence-id="3"] [data-text-offset]').first();
    await expect(line).toBeVisible({ timeout: 10_000 });
    await line.evaluate((el) => {
      const range = document.createRange();
      range.setStart(el.firstChild!, 2);
      range.setEnd(el.firstChild!, 8);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
    });
    const title = page.getByText('Assign selection to');
    await expect(title).toBeVisible();
    return { title, names: title.locator('xpath=..').getByRole('button') };
  }

  for (const key of ['Enter', 'Space']) {
    test(`${key} on a name reached with Tab assigns once`, async ({ page }) => {
      test.slow(); // many Tab presses
      const { title, names } = await selectPart(page);
      const before = await snapshot(page);
      await tabTo(page, names.first());
      await page.keyboard.press(key);
      await expect(title).toBeHidden();
      expect(await snapshot(page)).toEqual({
        pieces: before.pieces + 2,
        note: '1 sentence reassigned.',
      });
    });
  }

  test('a mouse click assigns once', async ({ page }) => {
    const { title, names } = await selectPart(page);
    const before = await snapshot(page);
    await names.nth(1).click();
    await expect(title).toBeHidden();
    expect(await snapshot(page)).toEqual({
      pieces: before.pieces + 2,
      note: '1 sentence reassigned.',
    });
  });
});

test.describe('tag suggestions', () => {
  /* Carrick's Compass has no tags, so every tag of the library is suggested. */
  async function openTagInput(page: Page) {
    await page.goto('/#/');
    await page
      .getByTestId('book-meta-strip-cc')
      .locator('xpath=ancestor::*[.//button[@aria-label="Book options"]][1]')
      .getByRole('button', { name: 'Book options' })
      .click();
    await page.getByRole('button', { name: 'Edit details' }).click();
    const input = page.getByLabel('Add tag');
    await input.click();
    await expect(page.getByTestId('tag-suggestions')).toBeVisible();
    return input;
  }

  for (const key of ['Enter', 'Space']) {
    test(`a suggestion reached with Tab stays, and ${key} adds it`, async ({ page }) => {
      const input = await openTagInput(page);
      const first = page.getByTestId('tag-suggestion-favourite');
      await page.keyboard.press('Tab');
      await expect(first).toBeFocused();
      await page.waitForTimeout(400); // past the deferred close of the list
      await expect(first).toBeFocused();
      await page.keyboard.press(key);
      await expect(page.getByTestId('tag-chip-favourite')).toHaveCount(1);
      await expect(input).toBeFocused();
      await expect(input).toHaveValue('');
      await expect(page.getByTestId('tag-suggestion-series-1')).toBeVisible();
      await page.waitForTimeout(400);
      await expect(page.getByTestId('tag-suggestions')).toBeVisible();
    });
  }

  test('Tab past the suggestions closes the list', async ({ page }) => {
    await openTagInput(page);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await page.waitForTimeout(400);
    await expect(page.getByTestId('tag-suggestions')).toBeVisible();
    for (let i = 0; i < 3; i++) await page.keyboard.press('Tab'); // two suggestions, then out
    await expect(page.getByTestId('tag-suggestions')).toBeHidden();
  });

  test('a mouse click adds a suggestion once', async ({ page }) => {
    const input = await openTagInput(page);
    await page.getByTestId('tag-suggestion-favourite').click();
    await expect(page.getByTestId('tag-chip-favourite')).toHaveCount(1);
    await expect(input).toBeFocused();
    await expect(page.getByTestId('tag-suggestion-series-1')).toBeVisible();
  });
});
