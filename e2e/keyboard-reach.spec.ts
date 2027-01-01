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
    await playChapter(page); // Space is the player's shortcut now
    await tabTo(page, help(page), 'Shift+Tab');
    await page.keyboard.press('Space');
    await expect(entry(page, 'Help')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(help(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(entry(page, 'Help')).toBeFocused();
    await page.keyboard.press('Space');
    /* Had the player taken this Space, the link would not have been followed. */
    await expect(page).toHaveURL(/#\/help$/);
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

  test.use({ viewport: { width: 1280, height: 700 } });

  async function scrollToHeight(line: Locator, y: number) {
    await line.evaluate((el, top) => {
      let box = el.parentElement;
      while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      (box ?? window).scrollBy(0, el.getBoundingClientRect().top - top);
    }, y);
    expect(Math.abs((await line.boundingBox())!.y - y)).toBeLessThan(5);
  }

  /* Selects part of a line, so that assigning it splits the line: a second assignment would
     show as a second move. `y` scrolls the line to that height first; without it the line
     stays where the chapter put it, which for sentence 3 is below the window. */
  async function selectPart(page: Page, { y, size }: { y?: number; size?: Size } = {}) {
    await goToConfirm(page);
    await confirmCastAndReachManuscript(page);
    await openChapter3(page);
    if (size) await page.setViewportSize(size);
    const line = page.locator('[data-sentence-id="3"] [data-text-offset]').first();
    await expect(line).toBeVisible({ timeout: 10_000 });
    if (y !== undefined) await scrollToHeight(line, y);
    await line.evaluate((el) => {
      const range = document.createRange();
      range.setStart(el.firstChild!, 2);
      range.setEnd(el.firstChild!, 8);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
    });
    const title = page.getByText('Assign selection to');
    await expect(title).toBeVisible();
    const popover = title.locator('xpath=..');
    return { title, popover, line, names: popover.getByRole('button') };
  }

  type Size = { width: number; height: number };

  const selected = (page: Page) => page.evaluate(() => String(window.getSelection()));

  async function expectAssignedOnce(page: Page, before: { pieces: number }) {
    await expect(page.getByText('Assign selection to')).toBeHidden();
    expect(await snapshot(page)).toEqual({
      pieces: before.pieces + 2,
      note: '1 sentence reassigned.',
    });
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
    await expectAssignedOnce(page, before);
  });

  test('a fast double click assigns once', async ({ page }) => {
    const { names } = await selectPart(page, { y: 450 });
    const before = await snapshot(page);
    await names.nth(1).dblclick();
    await expectAssignedOnce(page, before);
  });

  for (const button of ['right', 'middle'] as const) {
    test(`a ${button} click assigns nothing and keeps the selection`, async ({ page }) => {
      const { title, names } = await selectPart(page, { y: 450 });
      const before = await snapshot(page);
      const words = await selected(page);
      await names.nth(1).click({ button });
      await page.waitForTimeout(200);
      await expect(title).toBeVisible();
      expect(await selected(page)).toBe(words);
      expect(await snapshot(page)).toEqual(before);
    });
  }

  test('a press on the popover beside the names keeps the selection', async ({ page }) => {
    const { title } = await selectPart(page, { y: 450 });
    const words = await selected(page);
    await title.click();
    await page.waitForTimeout(200);
    await expect(title).toBeVisible();
    expect(await selected(page)).toBe(words);
  });

  /* A real drag, as the list opens under the moving pointer: line 1 to line 3 of a sentence that
     is high in the window, and the same back up. */
  for (const way of ['down', 'up'] as const) {
    test(`dragging ${way} over three lines selects them and leaves the names open`, async ({
      page,
    }) => {
      await goToConfirm(page);
      await confirmCastAndReachManuscript(page);
      await openChapter3(page);
      const line = page.locator('[data-sentence-id="2"] [data-text-offset]').first();
      await expect(line).toBeVisible({ timeout: 10_000 });
      await scrollToHeight(line, way === 'down' ? 150 : 400);
      /* The release is on the third line (the first, going up) through the middle of the column,
         where the list opens; the other end is the outer end of the third or first line. */
      const { press, release, words } = await line.evaluate((el, down) => {
        const [first, , third] = [...el.getClientRects()];
        const middle = first.left + 100;
        const top = { x: down ? first.left + 1 : middle, y: first.top + first.height / 2 };
        const bottom = { x: down ? middle : third.right - 1, y: third.top + third.height / 2 };
        const range = document.caretRangeFromPoint(top.x, top.y)!;
        const last = document.caretRangeFromPoint(bottom.x, bottom.y)!;
        range.setEnd(last.startContainer, last.startOffset);
        const [press, release] = down ? [top, bottom] : [bottom, top];
        return { press, release, words: range.toString() };
      }, way === 'down');
      expect(words.length).toBeGreaterThan(20);
      /* Along the pressed line to that column, then straight down or up, 25 px at a time. */
      let at = press;
      await page.mouse.move(at.x, at.y);
      await page.mouse.down();
      for (const next of [{ x: release.x, y: press.y }, release]) {
        const steps = Math.ceil(Math.hypot(next.x - at.x, next.y - at.y) / 25);
        for (let i = 1; i <= steps; i++) {
          await page.mouse.move(
            at.x + ((next.x - at.x) * i) / steps,
            at.y + ((next.y - at.y) * i) / steps,
          );
        }
        at = next;
      }
      await page.mouse.up();
      const title = page.getByText('Assign selection to');
      await expect(title).toBeVisible();
      expect(await selected(page)).toBe(words);
      const before = await snapshot(page);
      await title.locator('xpath=..').getByRole('button').nth(1).click();
      await expect(title).toBeHidden();
      const after = await snapshot(page);
      expect(after.pieces).toBeGreaterThan(before.pieces);
      expect(after.note).toBe('1 sentence reassigned.');
    });
  }

  /* The list lets the pointer through only while a button pressed outside it is held. */
  const through = (popover: Locator) =>
    popover.evaluate((el) => getComputedStyle(el).pointerEvents);

  test('a button released where the page does not hear it leaves the list usable', async ({
    page,
  }) => {
    const { popover } = await selectPart(page, { y: 450 });
    const outside = { bubbles: true, button: 0, buttons: 1 };
    await page.locator('body').dispatchEvent('pointerdown', outside);
    expect(await through(popover)).toBe('none');
    await page.mouse.move(5, 300); // no button is down
    expect(await through(popover)).toBe('auto');
    await page.locator('body').dispatchEvent('pointerdown', outside);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    expect(await through(popover)).toBe('auto');
    await page.locator('body').dispatchEvent('pointerdown', outside);
    await page.locator('body').dispatchEvent('pointercancel', { bubbles: true });
    expect(await through(popover)).toBe('auto');
    /* A press moves the focus off whatever had it: that blur is no release. */
    await page.getByRole('button', { name: /^CH 03/ }).focus();
    await page.locator('body').dispatchEvent('pointerdown', outside);
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    expect(await through(popover)).toBe('none');
    await page.locator('body').dispatchEvent('pointerup', { bubbles: true });
    /* A right button opens a menu that can swallow its release. */
    await page.locator('body').dispatchEvent('pointerdown', { bubbles: true, button: 2 });
    expect(await through(popover)).toBe('auto');
  });

  /* Inside the window, clear of the selected line. */
  async function expectPlaced(page: Page, popover: Locator, line: Locator) {
    const view = page.viewportSize()!;
    const box = (await popover.boundingBox())!;
    const words = (await line.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width);
    expect(box.y + box.height).toBeLessThanOrEqual(view.height);
    return { box, words };
  }

  test('with the line high in the window, the names open below it', async ({ page }) => {
    const { popover, line, names } = await selectPart(page, { y: 150 });
    const { box, words } = await expectPlaced(page, popover, line);
    expect(box.y).toBeGreaterThan(words.y);
    const before = await snapshot(page);
    await names.first().click();
    await expectAssignedOnce(page, before);
  });

  test('with the line low in the window, the names open above it', async ({ page }) => {
    const { popover, line } = await selectPart(page, { y: 600 });
    const { box, words } = await expectPlaced(page, popover, line);
    expect(box.y + box.height).toBeLessThanOrEqual(words.y);
  });

  test('in a short window the names scroll inside the popover', async ({ page }) => {
    const { popover, line, names } = await selectPart(page, {
      y: 150,
      size: { width: 1280, height: 300 },
    });
    await expectPlaced(page, popover, line);
    const list = popover.locator(':scope > div');
    expect(await list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    const before = await snapshot(page);
    await names.last().click();
    await expectAssignedOnce(page, before);
  });

  test('on a phone the names stay inside the window', async ({ page }) => {
    const { popover, line } = await selectPart(page, {
      y: 230,
      size: { width: 390, height: 844 },
    });
    await expectPlaced(page, popover, line);
  });

  test.describe('touch', () => {
    test.use({ hasTouch: true });

    test('a tap on a name assigns once', async ({ page }) => {
      const { names } = await selectPart(page, { y: 450 });
      const before = await snapshot(page);
      await names.nth(1).tap();
      await expectAssignedOnce(page, before);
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

  for (const button of ['right', 'middle'] as const) {
    test(`a ${button} click adds nothing and the input keeps the focus`, async ({ page }) => {
      const input = await openTagInput(page);
      await page.getByTestId('tag-suggestion-favourite').click({ button });
      await page.waitForTimeout(400);
      await expect(input).toBeFocused();
      await expect(page.getByTestId('tag-chip-favourite')).toHaveCount(0);
      await expect(page.getByTestId('tag-suggestions')).toBeVisible();
    });
  }

  test.describe('touch', () => {
    test.use({ hasTouch: true });

    test('a tap adds a suggestion and the input keeps the focus', async ({ page }) => {
      const input = await openTagInput(page);
      /* Counts a blur that a later `focus()` would hide. */
      await input.evaluate((el) =>
        el.addEventListener('blur', () => el.setAttribute('data-blurred', 'yes')),
      );
      await page.getByTestId('tag-suggestion-favourite').tap();
      await expect(page.getByTestId('tag-chip-favourite')).toHaveCount(1);
      await expect(input).toBeFocused();
      await expect(input).not.toHaveAttribute('data-blurred', 'yes');
    });
  });

  test('a mouse click adds a suggestion once', async ({ page }) => {
    const input = await openTagInput(page);
    await page.getByTestId('tag-suggestion-favourite').click();
    await expect(page.getByTestId('tag-chip-favourite')).toHaveCount(1);
    await expect(input).toBeFocused();
    await expect(page.getByTestId('tag-suggestion-series-1')).toBeVisible();
  });
});
