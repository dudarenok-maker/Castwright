/* A book opens from the keyboard (#6860), in the card view and the table view, and a character
   opens and takes a voice the same way. jsdom has no Tab order, so this needs a browser. */

import { test, expect, type Locator, type Page } from '@playwright/test';
import { waitForListenViewReady, waitForRouteReady } from './helpers';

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
  /* The book's own load replaces the chapters: add ours after it. */
  await page.waitForFunction(
    () =>
      (
        window as unknown as {
          __store__: { getState: () => { loadedBook: { loadedBookId: string | null } } };
        }
      ).__store__.getState().loadedBook.loadedBookId === 'ns',
  );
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
    /* The rows come before the voice cards: back is the short way to them. */
    await tabTo(page, name, target === 'cast name' ? 'Shift+Tab' : 'Tab');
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

/* The mock data has no drift for this book, so one event goes in through the store. A revisions
   poll replaces the book's drift whenever it lands, so the event goes back in each time. */
async function addDrift(page: Page) {
  await page.evaluate(() => {
    const { dispatch, getState, subscribe } = (
      window as unknown as {
        __store__: {
          dispatch: (a: unknown) => void;
          getState: () => { revisions: { drift: { id: string }[] } };
          subscribe: (listener: () => void) => void;
        };
      }
    ).__store__;
    const profile = { voiceId: 'v', gender: 'male', ageRange: 'adult', attributes: [] };
    const tone = { warmth: 50, pace: 50, authority: 50, emotion: 50 };
    const event = {
      id: 'drift:ns:1:marcus:register',
      bookId: 'ns',
      characterId: 'marcus',
      chapterId: 1,
      chapterTitle: 'One',
      severity: 'mild',
      factor: 'register',
      factorLabel: 'Vocabulary register',
      description: 'Drift.',
      metrics: { current: 1, expected: 2, unit: 'informality' },
      snapshot: { ...profile, tone },
      current: { ...profile, tone, name: 'Marcus the Cook' },
    };
    const add = () => {
      if (getState().revisions.drift.some((d) => d.id === event.id)) return;
      dispatch({ type: 'revisions/applyBackgroundPoll', payload: { bookId: 'ns', drift: [event] } });
    };
    subscribe(add);
    add();
  });
}

/* A click leaves the focus on the button in Chromium and Firefox. Space is still the player's
   then, as on a click anywhere else: only a button reached by keyboard keeps it. */
async function spaceTogglesPlayback(page: Page) {
  const transport = page.getByRole('button', { name: /^(Play|Pause)$/ });
  const first = (await transport.getAttribute('aria-label'))!;
  const second = first === 'Play' ? 'Pause' : 'Play';
  for (const label of [second, first]) {
    await page.keyboard.press('Space');
    await expect(transport).toHaveAttribute('aria-label', label);
  }
}

for (const target of ['cast name', 'voice card name', 'drift badge']) {
  test(`after a mouse click on a ${target}, Space still plays and pauses`, async ({ page }) => {
    await openCast(page);
    if (target === 'voice card name') {
      await page.getByRole('button', { name: 'This book', exact: true }).click();
    }
    await loadPlayer(page);
    if (target === 'drift badge') await addDrift(page);
    const clicked =
      target === 'cast name'
        ? page.getByTestId('cast-row-marcus').getByRole('button', { name: 'Marcus the Cook', exact: true })
        : target === 'voice card name'
          ? page.locator('aside').getByRole('button', { name: 'Eliza Gray', exact: true })
          : page.getByTestId('cast-row-marcus').getByRole('button', { name: /with voice drift/ });
    await clicked.click();
    const opened = page.getByRole('dialog');
    await expect(opened).toBeVisible();
    /* With what the click opened still up, and again once it is closed. */
    await spaceTogglesPlayback(page);
    await page.mouse.click(5, 200); // the backdrop
    await expect(opened).toBeHidden();
    await spaceTogglesPlayback(page);
    await expect(opened).toBeHidden();
  });
}

/* A drag, a right click and a tap leave focus on the button too, and only the tap clicks it. */
for (const target of ['a character', 'nothing']) {
  test(`after a voice card is dragged by its name onto ${target}, Space plays and pauses`, async ({
    page,
  }) => {
    await openCast(page);
    await page.getByRole('button', { name: 'This book', exact: true }).click();
    await loadPlayer(page);
    const name = page.locator('aside').getByRole('button', { name: 'Eliza Gray', exact: true });
    const row = page.getByTestId('cast-row-marcus');
    /* The row starts below the window, under the player: a drop there lands on nothing. */
    await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await name.dragTo(target === 'a character' ? row : page.getByRole('banner'));
    if (target === 'a character') await expect(row).toContainText('Kore');
    else await expect(row).not.toContainText('Kore');
    await spaceTogglesPlayback(page);
    await expect(page.getByRole('dialog')).toBeHidden();
  });
}

test('after a right click on a cast name, Space plays and pauses', async ({ page }) => {
  await openCast(page);
  await loadPlayer(page);
  const name = page
    .getByTestId('cast-row-marcus')
    .getByRole('button', { name: 'Marcus the Cook', exact: true });
  await name.click({ button: 'right' });
  await spaceTogglesPlayback(page);
  await expect(page.getByRole('dialog')).toBeHidden();
});

test.describe('touch', () => {
  test.use({ hasTouch: true });

  test('after a tap on a cast name, Space plays and pauses', async ({ page }) => {
    await openCast(page);
    await loadPlayer(page);
    await page
      .getByTestId('cast-row-marcus')
      .getByRole('button', { name: 'Marcus the Cook', exact: true })
      .tap();
    await expect(page.getByRole('dialog')).toBeVisible();
    await spaceTogglesPlayback(page);
  });
});

/* #7005 — the general rule, on the player's own controls: a plain button and a menu entry. The app
   has no `role="switch"`; the switch is in the unit tests. */
test.describe('Space on the player’s controls', () => {
  const transport = (page: Page) => page.getByRole('button', { name: /^(Play|Pause)$/ });

  /* Twice the same answer, a moment apart: a second toggle would have landed by then. */
  async function stays(page: Page, label: string) {
    await expect(transport(page)).toHaveAttribute('aria-label', label);
    await page.waitForTimeout(250);
    await expect(transport(page)).toHaveAttribute('aria-label', label);
  }

  async function openPlayer(page: Page) {
    await openCast(page);
    await loadPlayer(page);
    const label = (await transport(page).getAttribute('aria-label'))!;
    return { label, other: label === 'Play' ? 'Pause' : 'Play' };
  }

  test('Tab to Play: one Space toggles once, also when held', async ({ page }) => {
    test.slow(); // many Tab presses
    const { label, other } = await openPlayer(page);
    await tabTo(page, transport(page), 'Shift+Tab');
    await page.keyboard.press('Space');
    await stays(page, other);
    for (let i = 0; i < 3; i++) await page.keyboard.down('Space'); // the later ones are repeats
    await page.keyboard.up('Space');
    await stays(page, label);
  });

  test('Tab to a menu button and a menu entry: Space presses them only', async ({ page }) => {
    test.slow(); // many Tab presses
    const { label } = await openPlayer(page);
    const speed = page.getByRole('button', { name: 'Playback speed' });
    await tabTo(page, speed, 'Shift+Tab');
    await page.keyboard.press('Space');
    const entry = page.getByRole('menuitemradio', { name: /1\.5/ });
    await expect(entry).toBeVisible();
    await tabTo(page, entry);
    await page.keyboard.press('Space');
    await expect(speed).toContainText('1.5');
    await stays(page, label);
  });

  test('after a mouse click, Space plays and pauses and presses nothing', async ({ page }) => {
    const { label, other } = await openPlayer(page);
    const speed = page.getByRole('button', { name: 'Playback speed' });
    await speed.click();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Space');
    await stays(page, other);
    await expect(menu).toBeVisible(); // a press would have closed it
    await page.keyboard.press('Space');
    await stays(page, label);
    await expect(menu).toBeVisible();
    /* The player's own button: the click toggles, then each Space toggles once. */
    await transport(page).click();
    await stays(page, other);
    await page.keyboard.press('Space');
    await stays(page, label);
  });

  /* The restructure page of a book whose chapter is playing: the player comes along. */
  async function openRestructure(page: Page) {
    await page.goto('/#/books/sb/listen');
    await waitForListenViewReady(page, /Solway Bay/i);
    await page.getByRole('button', { name: /Play from the start/i }).click();
    await expect(transport(page)).toHaveAttribute('aria-label', 'Pause');
    await page.goto('/#/books/sb/restructure');
    await expect(page.getByTestId('restructure-row-1')).toBeVisible();
    await stays(page, 'Pause');
  }
  const handle = (page: Page) =>
    page.getByTestId('restructure-row-1').getByRole('button', { name: /^Reorder chapter/ });

  test('a tick box ticked with the mouse still takes Space', async ({ page }) => {
    await openRestructure(page);
    const box = page.getByTestId('restructure-check-1');
    await box.click();
    await expect(box).toBeChecked();
    await page.keyboard.press('Space');
    await expect(box).not.toBeChecked();
    await stays(page, 'Pause');
  });

  test('one Space on a chapter drag handle does one thing', async ({ page }) => {
    await openRestructure(page);
    await handle(page).click();
    await page.keyboard.press('Space');
    await stays(page, 'Play');
    await expect(handle(page)).not.toHaveAttribute('aria-pressed', 'true');
    /* Picked up with Enter after the click: Space drops it, and does not also play. */
    await page.keyboard.press('Enter');
    await expect(handle(page)).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Space');
    await expect(handle(page)).not.toHaveAttribute('aria-pressed', 'true');
    await stays(page, 'Play');
    /* Picked up, then a click elsewhere: Space still drops it, and does not also play. */
    await handle(page).focus();
    await page.keyboard.press('Enter');
    await expect(handle(page)).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('restructure-position-1').click();
    await expect(handle(page)).not.toBeFocused();
    await expect(handle(page)).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Space');
    await expect(handle(page)).not.toHaveAttribute('aria-pressed', 'true');
    await stays(page, 'Play');
    /* Tab back to it, from the text beside it: now Space picks the chapter up, and drops it. */
    await page.getByTestId('restructure-position-1').click();
    await page.keyboard.press('Shift+Tab');
    await expect(handle(page)).toBeFocused();
    await page.keyboard.press('Space');
    await expect(handle(page)).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Space');
    await expect(handle(page)).not.toHaveAttribute('aria-pressed', 'true');
    await stays(page, 'Play');
  });

  test('a menu opened with the mouse and closed with Escape leaves Space to the player', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1100, height: 720 }); // the nav is a menu below 1280
    const { other } = await openPlayer(page);
    const toggle = page.getByTestId('topbar-nav-toggle');
    const drawer = page.getByTestId('topbar-nav-drawer');
    await toggle.click();
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Space');
    await stays(page, other);
    await expect(drawer).toBeHidden();
  });

  /* A scrollbar drag or a touch scroll sends a press and leaves the focus. A headless browser has
     no scrollbar to drag, so the press is sent to the page itself. */
  test('a press elsewhere leaves Space with a tabbed button', async ({ page }) => {
    test.slow(); // many Tab presses
    const { label } = await openPlayer(page);
    const speed = page.getByRole('button', { name: 'Playback speed' });
    await tabTo(page, speed, 'Shift+Tab');
    await page.locator('body').dispatchEvent('pointerdown');
    await page.keyboard.press('Space');
    await expect(page.getByRole('menu')).toBeVisible();
    await stays(page, label);
  });

  test('the Help menu’s Help entry: Space opens it once after Tab, not after a click', async ({
    page,
  }) => {
    test.slow(); // many Tab presses
    const { label, other } = await openPlayer(page);
    const help = page.getByRole('menuitem', { name: 'Help', exact: true });
    const question = page.getByTestId('topbar-help');
    /* Counted and held back: following it takes the player away. */
    const count = () =>
      help.evaluate((el) => {
        const w = window as unknown as { followed: number };
        w.followed = 0;
        el.addEventListener('click', (e) => {
          w.followed++;
          e.preventDefault();
        });
      });
    const followed = () => page.evaluate(() => (window as unknown as { followed: number }).followed);

    await question.click();
    await count();
    await page.keyboard.press('Space');
    await stays(page, other);
    expect(await followed()).toBe(0);
    await expect(help).toBeVisible(); // Space pressed neither the "?" nor the entry
    await question.click(); // closed again
    await expect(help).toBeHidden();

    await tabTo(page, question, 'Shift+Tab');
    await page.keyboard.press('Enter');
    await expect(help).toBeVisible();
    await count();
    await tabTo(page, help);
    const top = await page.evaluate(() => window.scrollY);
    await page.keyboard.press('Space');
    await stays(page, other);
    expect(await followed()).toBe(1);
    expect(await page.evaluate(() => window.scrollY)).toBe(top);
    expect(label).not.toBe(other);
  });
});

test('Tab and Enter open a voice on the Voices page', async ({ page }) => {
  test.slow(); // many Tab presses
  await page.goto('/#/voices');
  await waitForRouteReady(page);
  const name = page.getByRole('button', { name: 'Eliza Gray', exact: true }).first();
  await pressOn(page, name);
  await expect(page).toHaveURL(/#\/books\/[^/]+\//, { timeout: 5_000 });
});
