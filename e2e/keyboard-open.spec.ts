/* A book opens from the keyboard (#6860), in the card view and the table view, and a character
   opens and takes a voice the same way. jsdom has no Tab order, so this needs a browser. */

import { test, expect, type Locator, type Page } from '@playwright/test';
import { waitForRouteReady } from './helpers';

async function openLibrary(page: Page, view: 'card' | 'table') {
  await page.addInitScript((v) => window.localStorage.setItem('library.viewMode', v), view);
  await page.goto('/');
  await expect(page.getByTestId(`library-view-mode-${view}`)).toHaveAttribute(
    'aria-pressed',
    'true',
    { timeout: 10_000 },
  );
}

async function tabTo(page: Page, target: Locator, key: 'Tab' | 'Shift+Tab' = 'Tab') {
  await expect(target).toBeVisible();
  for (let i = 0; i < 300; i++) {
    await page.keyboard.press(key);
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error('Tab never reached the target');
}

for (const view of ['card', 'table'] as const) {
  test.describe(`${view} view`, () => {
    for (const key of ['Enter', 'Space']) {
      test(`Tab reaches the book title and ${key} opens the book`, async ({ page }) => {
        await openLibrary(page, view);
        await tabTo(page, page.getByRole('button', { name: 'Solway Bay', exact: true }));
        await page.keyboard.press(key);
        await expect(page).toHaveURL(/#\/books\/sb\//, { timeout: 5_000 });
      });
    }

    test("Enter on the book's menu opens only the menu, and a dialog opens no book", async ({
      page,
    }) => {
      await openLibrary(page, view);
      /* 'sb' is the first book on the page in both views, so its title comes just before or
         after its menu; the card menu has no per-book name, hence the scoping. */
      const book =
        view === 'card'
          ? page.locator('article', { has: page.getByTestId('book-meta-strip-sb') })
          : page.getByTestId('library-table-row-sb');
      const menu = book.getByRole('button', {
        name: view === 'card' ? 'Book options' : 'Actions for Solway Bay',
      });
      await tabTo(page, menu);
      const library = page.url();
      await page.keyboard.press('Enter');
      const edit = page.getByRole('button', { name: 'Edit details' });
      await expect(edit).toBeVisible();
      expect(page.url()).toBe(library);
      await tabTo(page, edit);
      await page.keyboard.press('Enter');
      const cancel = page.getByRole('button', { name: 'Cancel' });
      await tabTo(page, cancel);
      await page.keyboard.press('Enter');
      await expect(cancel).toBeHidden();
      expect(page.url()).toBe(library);
    });
  });
}

test('a long title on a card is still cut off with dots', async ({ page }) => {
  await openLibrary(page, 'card');
  const title = page.getByRole('button', { name: 'Solway Bay', exact: true });
  await expect(title).toBeVisible();
  const cut = await title.evaluate((el) => {
    el.textContent = 'A very long book title '.repeat(12);
    return {
      overflows: el.scrollWidth > el.clientWidth,
      fits: el.getBoundingClientRect().width <= el.parentElement!.getBoundingClientRect().width,
      ellipsis: getComputedStyle(el).textOverflow,
    };
  });
  expect(cut).toEqual({ overflows: true, fits: true, ellipsis: 'ellipsis' });
});

async function openCast(page: Page) {
  await page.goto('/#/books/ns/cast');
  await waitForRouteReady(page);
}

async function pressOn(page: Page, target: Locator, key: 'Tab' | 'Shift+Tab' = 'Tab') {
  await tabTo(page, target, key);
  await page.keyboard.press('Enter');
}

/* A series book opens the voice library on "Series"; Eliza is this book's own. */
async function assignEliza(page: Page) {
  await pressOn(
    page,
    page.getByRole('button', { name: 'Assign Eliza Gray to a character', exact: true }),
  );
  await pressOn(
    page,
    page.getByRole('button', { name: 'Assign Eliza Gray to Marcus the Cook', exact: true }),
    'Shift+Tab', // the rows come before the voice cards: back is the short way
  );
}

for (const size of [
  { label: 'desktop', width: 1280, height: 720 },
  { label: '390px', width: 390, height: 844 },
]) {
  test(`Tab and Enter open a character's profile (${size.label})`, async ({ page }) => {
    await page.setViewportSize(size);
    await openCast(page);
    /* His voice card's name is a button with the same name: scope to the cast list. */
    const list = page.getByTestId(size.label === 'desktop' ? 'cast-row-marcus' : 'cast-cards');
    await pressOn(page, list.getByRole('button', { name: 'Marcus the Cook', exact: true }));
    await expect(page.getByText(/Model voice/i).first()).toBeVisible({ timeout: 5_000 });
  });
}

test('Tab and Enter assign a voice to a character and keep the focus', async ({ page }) => {
  test.slow(); // many Tab presses
  await openCast(page);
  await pressOn(page, page.getByRole('button', { name: 'This book', exact: true }));
  const row = page.getByTestId('cast-row-marcus');
  await expect(row).not.toContainText('Kore');
  await assignEliza(page);
  await expect(page.getByTestId('tap-assign-banner')).toBeHidden();
  await expect(row).toContainText('Kore');
  /* Scoped to the row: his voice card's name is a button with the same name. */
  await expect(row.getByRole('button', { name: 'Marcus the Cook', exact: true })).toBeFocused();
  await expect(page.getByText(/Model voice/i)).toHaveCount(0);
});

test('closing the replace-voice question puts the focus back on the name', async ({ page }) => {
  test.slow(); // many Tab presses
  /* Only a designed (Qwen) voice asks before it is replaced. */
  await page.addInitScript(() => {
    const raw = window.localStorage.getItem('persist:ui');
    const blob = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    blob.ttsModelKey = JSON.stringify('qwen3-tts-0.6b');
    blob.ttsModelKeyExplicit = JSON.stringify(true);
    window.localStorage.setItem('persist:ui', JSON.stringify(blob));
  });
  await openCast(page);
  await pressOn(page, page.getByRole('button', { name: 'This book', exact: true }));
  await assignEliza(page);
  const row = page.getByTestId('cast-row-marcus');
  await expect(row.getByText('Designed', { exact: true })).toBeVisible();
  await assignEliza(page);
  const keep = page.getByRole('button', { name: 'Keep current voice' });
  await pressOn(page, keep);
  await expect(keep).toBeHidden();
  await expect(row.getByRole('button', { name: 'Marcus the Cook', exact: true })).toBeFocused();
});

/* With a chapter in the player, Space is the window's play/pause shortcut. No mock book has both
   chapters and a full cast, so the chapter goes in through the store. */
async function loadPlayer(page: Page) {
  await page.evaluate(() => {
    const { dispatch } = (window as unknown as { __store__: { dispatch: (a: unknown) => void } })
      .__store__;
    const chapter = { id: 1, title: 'One', duration: '01:00', state: 'done', characters: {} };
    dispatch({ type: 'chapters/setChapters', payload: [chapter] });
    dispatch({ type: 'ui/setCurrentTrack', payload: 1 });
  });
  await expect(page.getByRole('button', { name: 'Close player' })).toBeVisible();
}

for (const target of ['cast name', 'voice card name']) {
  test(`Space on a ${target} opens the profile while a chapter is in the player`, async ({
    page,
  }) => {
    test.slow(); // many Tab presses
    await openCast(page);
    await pressOn(page, page.getByRole('button', { name: 'This book', exact: true }));
    await loadPlayer(page);
    const scope =
      target === 'cast name' ? page.getByTestId('cast-row-marcus') : page.locator('aside');
    const name = scope.getByRole('button', {
      name: target === 'cast name' ? 'Marcus the Cook' : 'Eliza Gray',
      exact: true,
    });
    await tabTo(page, name);
    await page.keyboard.press('Space');
    const who = target === 'cast name' ? 'Marcus the Cook' : 'Eliza Gray';
    await expect(page.getByRole('dialog', { name: `${who} profile` })).toBeVisible();
  });
}

test('Space on a cast name assigns the waiting voice while a chapter is in the player', async ({
  page,
}) => {
  test.slow(); // many Tab presses
  await openCast(page);
  await pressOn(page, page.getByRole('button', { name: 'This book', exact: true }));
  await loadPlayer(page);
  await pressOn(
    page,
    page.getByRole('button', { name: 'Assign Eliza Gray to a character', exact: true }),
  );
  await tabTo(
    page,
    page.getByRole('button', { name: 'Assign Eliza Gray to Marcus the Cook', exact: true }),
    'Shift+Tab',
  );
  await page.keyboard.press('Space');
  await expect(page.getByTestId('tap-assign-banner')).toBeHidden();
  await expect(page.getByTestId('cast-row-marcus')).toContainText('Kore');
});

test('Tab and Enter open a voice on the Voices page', async ({ page }) => {
  test.slow(); // many Tab presses
  await page.goto('/#/voices');
  await waitForRouteReady(page);
  const name = page.getByRole('button', { name: 'Eliza Gray', exact: true }).first();
  await pressOn(page, name);
  await expect(page).toHaveURL(/#\/books\/[^/]+\//, { timeout: 5_000 });
});
