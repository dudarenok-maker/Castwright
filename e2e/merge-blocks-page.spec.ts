/* #6866 — while characters are being merged the page takes no input: an edit made then would
 * write the merged-away character back. The merge request is held open through
 * `window.__mockMergeHold`, then released. Desktop, tablet and phone sizes.
 */

import { test, expect, type Page } from '@playwright/test';

/* Cold boot → upload → confirm cast → Eliza's drawer → pick Marcus. */
async function reachConfirm(page: Page) {
  await page.goto('/');
  await bookToConfirm(page);
}

async function bookToConfirm(page: Page) {
  await page
    .getByRole('button', { name: /Start a new book/i })
    .first()
    .click();
  await page.getByRole('button', { name: /Paste text/i }).click();
  await page.locator('textarea').fill('# Merge Block Test\n\n# Chapter 1\n\nA tiny paragraph.\n');
  await page.getByRole('button', { name: /Upload pasted text/i }).click();
  await page.getByPlaceholder(/Ursula K\. Le Guin/i).fill('E2E Author');
  await page.getByRole('button', { name: /Save book and start analysis/i }).click();
  await page.getByRole('button', { name: /Start analysis/i }).click();
  await expect(page).toHaveURL(/#\/books\/.+\/confirm$/, { timeout: 15_000 });
}

async function pickMarcus(page: Page) {
  await page.getByText('Eliza Gray').first().click();
  await expect(page).toHaveURL(/profile=eliza/);
  await page.getByRole('button', { name: /Merge Eliza into another character/i }).click();
  await page.getByRole('button', { name: /Merge target/i }).click();
  const picker = page.getByRole('dialog', { name: /Reassign speaker/i });
  await picker.getByPlaceholder('Search character…').fill('Marc');
  await picker.getByRole('option').first().click();
}

async function chooseMerge(page: Page) {
  await reachConfirm(page);
  await pickMarcus(page);
}

/* #6391 — Eliza is the only one on her designed voice, so the merge asks first. */
async function answerLastVoice(page: Page) {
  const question = page.getByRole('dialog', { name: /Merge these characters/i });
  await expect(question).toContainText('No other character uses this voice');
  await question.getByRole('button', { name: /^Merge$/ }).click();
}

const holdMerge = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as {
      __mockMergeHold?: Promise<void>;
      __releaseMerge?: () => void;
      __keys: number;
    };
    w.__mockMergeHold = new Promise<void>((resolve) => (w.__releaseMerge = resolve));
    w.__keys = 0;
    window.addEventListener('keydown', () => w.__keys++);
  });
const keysHeard = (page: Page) =>
  page.evaluate(() => (window as unknown as { __keys: number }).__keys);

for (const [size, viewport] of [
  ['desktop', { width: 1280, height: 800 }],
  ['tablet', { width: 820, height: 1180 }],
  ['phone', { width: 375, height: 667 }],
] as const) {
  test(`the page is blocked while characters are merged (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await chooseMerge(page);
    await holdMerge(page);
    const merge = page.getByRole('button', { name: /^Merge$/i });
    const where = (await merge.boundingBox())!;
    const url = page.url();
    await merge.click();
    await answerLastVoice(page);

    const cover = page.getByTestId('merge-cover');
    await expect(cover).toContainText('Merging characters…');
    await expect(page.locator('#root')).toHaveAttribute('inert', '');
    const box = (await cover.boundingBox())!;
    expect(box).toEqual({ x: 0, y: 0, ...viewport });

    /* A click where Merge was, and at the corners, reaches the cover only. */
    for (const [x, y] of [
      [where.x + where.width / 2, where.y + where.height / 2],
      [8, 8],
      [viewport.width - 8, 8],
    ]) {
      expect(
        await page.evaluate(
          ([px, py]) => !!document.elementFromPoint(px, py)?.closest('[data-testid="merge-cover"]'),
          [x, y],
        ),
      ).toBe(true);
      await page.mouse.click(x, y);
    }
    for (const key of ['Escape', 'Tab', 'Enter', 'Space', 'm', 'j']) await page.keyboard.press(key);
    expect(await keysHeard(page)).toBe(0);
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    /* Back would leave the app from here: the browser asks, and the answer is no. */
    const asked: string[] = [];
    page.on('dialog', (dialog) => {
      asked.push(dialog.type());
      void dialog.dismiss();
    });
    await page.evaluate(() => history.back());
    await expect.poll(() => asked).toEqual(['beforeunload']);
    await expect(page).toHaveURL(url);
    await expect(cover).toBeVisible();

    await page.evaluate(() =>
      (window as unknown as { __releaseMerge: () => void }).__releaseMerge(),
    );
    await expect(cover).toBeHidden();
    await expect(page.locator('#root')).not.toHaveAttribute('inert', '');
    await expect(page).not.toHaveURL(/profile=eliza/);
    await page.keyboard.press('m');
    expect(await keysHeard(page)).toBe(1);
    await page.goBack();
    await expect(page).not.toHaveURL(/\/confirm$/);
  });
}

test('a failed merge gives the focus back to the pressed button', async ({ page }) => {
  await chooseMerge(page);
  await page.evaluate(() => {
    const w = window as unknown as { __mockMergeHold?: Promise<void>; __failMerge?: () => void };
    w.__mockMergeHold = new Promise<void>(
      (_, reject) => (w.__failMerge = () => reject(new Error('the merge failed'))),
    );
  });
  const merge = page.getByRole('button', { name: /^Merge$/i });
  await merge.click();
  await answerLastVoice(page);
  await expect(page.getByTestId('merge-cover')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __failMerge: () => void }).__failMerge());

  await expect(page.getByTestId('merge-cover')).toBeHidden();
  await expect(merge).toBeEnabled();
  await expect(merge).toBeFocused();
});

test('a no to the last-voice question gives the focus back to the pressed button', async ({
  page,
}) => {
  await chooseMerge(page);
  const merge = page.getByRole('button', { name: /^Merge$/i });
  await merge.click();
  const question = page.getByRole('dialog', { name: /Merge these characters/i });
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toBeHidden();
  await expect(merge).toBeEnabled();
  await expect(merge).toBeFocused();
});

/* The app replaces its history entry as views change, so the entries behind Cast are made
   here, carrying the router's own index. */
test('two quick Backs during a merge leave the address and the screen in step', async ({ page }) => {
  await chooseMerge(page);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).first().click();
  await page.getByRole('button', { name: /Confirm cast and design voices/i }).click();
  await expect(page).toHaveURL(/\/cast$/);
  await page.evaluate(() => {
    const cast = location.hash;
    const entries = [cast.replace('/cast', '/manuscript'), cast.replace('/cast', '/generate'), cast];
    entries.forEach((url, i) => {
      history.pushState({ idx: i + 1 }, '', url);
      dispatchEvent(new PopStateEvent('popstate'));
    });
  });
  await page.getByText('Reluctant stowaway').first().click();
  await page.getByRole('button', { name: /Merge Eliza into another character/i }).click();
  await page.getByRole('button', { name: /Merge target/i }).click();
  const picker = page.getByRole('dialog', { name: /Reassign speaker/i });
  await picker.getByPlaceholder('Search character…').fill('Marc');
  await picker.getByRole('option').first().click();
  await expect(page).toHaveURL(/\/cast\?profile=eliza/);
  const url = page.url();
  await page.evaluate(() => {
    const w = window as unknown as { __mockMergeHold?: Promise<void>; __failMerge?: () => void };
    w.__mockMergeHold = new Promise<void>(
      (_, reject) => (w.__failMerge = () => reject(new Error('the merge failed'))),
    );
  });
  /* The suggestion cards have their own Merge buttons; the drawer's comes last. */
  await page.getByRole('button', { name: /^Merge$/i }).last().click();
  await answerLastVoice(page);
  await expect(page.getByTestId('merge-cover')).toBeVisible();
  await page.evaluate(() => {
    history.back();
    history.back();
  });
  await expect(page).toHaveURL(/\/manuscript/);

  await page.evaluate(() => (window as unknown as { __failMerge: () => void }).__failMerge());
  await expect(page.getByTestId('merge-cover')).toBeHidden();
  await expect(page).toHaveURL(url);
});

/* #7083 — entries the router did not make: a plain `#/…` link and typed addresses. The book is
   the third entry and one more lies ahead of it. A mark on the window tells a reload. */
type Entries = { at: number; urls: string[]; sameDocument: boolean };
const entries = (page: Page): Promise<Entries> =>
  page.evaluate(() => {
    const { __mark, __navigation } = window as unknown as {
      __mark?: true;
      __navigation?: Navigation;
    };
    const navigation = __navigation ?? window.navigation;
    return {
      at: navigation.currentEntry!.index,
      urls: navigation.entries().map((e) => new URL(e.url!).hash),
      sameDocument: __mark === true,
    };
  });
const put = (urls: string[], fromEnd: number, url: string) =>
  urls.map((was, i) => (i === urls.length - fromEnd ? url : was));
const typeAddress = (page: Page, hash: string) =>
  page.evaluate((to) => void (location.hash = to), hash);
const mark = (page: Page) =>
  page.evaluate(() => void ((window as unknown as { __mark: true }).__mark = true));
const countMoves = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __pops: number };
    w.__pops = 0;
    addEventListener('popstate', () => w.__pops++);
  });
const moves = (page: Page) =>
  page.evaluate(() => (window as unknown as { __pops: number }).__pops);
const releaseMerge = (page: Page) =>
  page.evaluate(() => (window as unknown as { __releaseMerge: () => void }).__releaseMerge());

const removeNavigationApi = (page: Page) =>
  page.addInitScript(() => {
    (window as unknown as { __navigation: Navigation }).__navigation = window.navigation;
    Object.defineProperty(window, 'navigation', { value: undefined });
  });

async function mergeBetweenOtherEntries(page: Page, before: 'link' | 'typed') {
  await reachConfirm(page);
  await mark(page);
  const book = new URL(page.url()).hash;
  if (before === 'link') {
    await page.getByTestId('topbar-help').click();
    await page.getByRole('menuitem', { name: /^help$/i }).click();
  } else await typeAddress(page, '#/help');
  await expect(page.getByRole('heading', { name: 'Getting started' })).toBeVisible();
  await typeAddress(page, book);
  await expect(page.getByText('Eliza Gray').first()).toBeVisible();
  await typeAddress(page, '#/about');
  await expect(page.getByText('Eliza Gray')).toHaveCount(0);
  await page.evaluate(() => history.back());
  await pickMarcus(page);
  await holdMerge(page);
  await page.getByRole('button', { name: /^Merge$/i }).click();
  await answerLastVoice(page);
  await expect(page.getByTestId('merge-cover')).toBeVisible();
  const held = await entries(page);
  expect(held).toEqual({
    at: held.urls.length - 2,
    urls: [...held.urls.slice(0, -3), '#/help', `${book}?profile=eliza`, '#/about'],
    sameDocument: true,
  });
  return { held, merged: { ...held, urls: put(held.urls, 2, book) } };
}

for (const before of ['link', 'typed'] as const)
  for (const move of ['back', 'forward'] as const)
    test(`${move} during a merge stays on the book (${before} entry before it)`, async ({ page }) => {
      const { held, merged } = await mergeBetweenOtherEntries(page, before);
      await countMoves(page);
      await page.evaluate((to) => history[to](), move);
      /* Moved, and undone. */
      await expect.poll(() => moves(page)).toBe(2);
      expect(await entries(page)).toEqual(held);
      await expect(page.getByTestId('merge-cover')).toBeVisible();

      await releaseMerge(page);
      await expect(page.getByTestId('merge-cover')).toBeHidden();
      await expect.poll(() => entries(page)).toEqual(merged);
      await expect(page.getByRole('button', { name: /Confirm cast and design voices/i })).toBeVisible();
    });

test('an address typed during a merge does not leave the book', async ({ page }) => {
  const { held } = await mergeBetweenOtherEntries(page, 'typed');
  await typeAddress(page, '#/voices');
  await expect.poll(() => entries(page)).toEqual({ ...held, urls: put(held.urls, 1, '#/voices') });
  await expect(page.getByTestId('merge-cover')).toBeVisible();
});

/* The browser replaces the entry, so the router's count does not move. */
const dialogsAsked = (page: Page) => {
  const asked: string[] = [];
  page.on('dialog', (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  return asked;
};

test('the address already shown, entered during a merge, does not reload the page', async ({
  page,
}) => {
  const { merged } = await mergeBetweenOtherEntries(page, 'typed');
  const asked = dialogsAsked(page);
  await page.evaluate(() => location.assign(location.href));
  /* Long enough for an undo to ask. */
  await page.waitForTimeout(500);
  await releaseMerge(page);
  await expect(page.getByTestId('merge-cover')).toBeHidden();
  await expect.poll(() => entries(page)).toEqual(merged);
  expect(asked).toEqual([]);
  await page.evaluate(() => history.back());
  await expect(page.getByRole('heading', { name: 'Getting started' })).toBeVisible();
});

/* No address bar makes this one, but its move is zero too. */
test('another address that replaces the entry during a merge stays on the book', async ({ page }) => {
  const { held, merged } = await mergeBetweenOtherEntries(page, 'typed');
  const asked = dialogsAsked(page);
  await page.evaluate(() => location.replace('#/voices'));
  await expect.poll(() => entries(page)).toEqual({ ...held, urls: put(held.urls, 2, '#/voices') });
  await expect(page.getByTestId('merge-cover')).toBeVisible();
  await releaseMerge(page);
  await expect(page.getByTestId('merge-cover')).toBeHidden();
  await expect.poll(() => entries(page)).toEqual(merged);
  await expect(page.getByRole('button', { name: /Confirm cast and design voices/i })).toBeVisible();
  expect(asked).toEqual([]);
});

test('a Back to an entry that shows the same page is not undone', async ({ page }) => {
  await reachConfirm(page);
  await mark(page);
  await pickMarcus(page);
  await page.evaluate(() => {
    history.pushState(null, '', location.href);
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await holdMerge(page);
  await page.getByRole('button', { name: /^Merge$/i }).click();
  await answerLastVoice(page);
  await expect(page.getByTestId('merge-cover')).toBeVisible();
  const held = await entries(page);
  await countMoves(page);
  await page.evaluate(() => history.back());
  await expect.poll(() => moves(page)).toBe(1);
  /* Long enough for an undo to land. */
  await page.waitForTimeout(500);
  expect(await entries(page)).toEqual({ ...held, at: held.at - 1 });
  await releaseMerge(page);
  await expect(page.getByTestId('merge-cover')).toBeHidden();
  await expect.poll(async () => (await entries(page)).at).toBe(held.at);
  expect((await entries(page)).sameDocument).toBe(true);
});

/* The address typed after the second Back replaces the book's entry: there is nothing to go
   back to, and the cover must not wait for it. */
for (const api of [true, false])
  test(`a merge ends soon when the book's entry is gone (${api ? 'with' : 'without'} the Navigation API)`, async ({
    page,
  }) => {
    if (!api) await removeNavigationApi(page);
    await mergeBetweenOtherEntries(page, 'typed');
    await page.evaluate(() => {
      history.back();
      history.back();
    });
    await expect(page).not.toHaveURL(/profile=eliza|#\/about/);
    await typeAddress(page, '#/voices');
    await page.waitForTimeout(500);
    const from = Date.now();
    await releaseMerge(page);
    await expect(page.getByTestId('merge-cover')).toBeHidden({ timeout: 15_000 });
    expect(Date.now() - from).toBeLessThan(5000);
    await expect(page).toHaveURL(/\/confirm$/);
    expect((await entries(page)).sameDocument).toBe(true);
  });

for (const end of [
  'while it is undone',
  'while it is undone late',
  'after two quick ones',
  'after two that are undone late',
])
  test(`a merge that ends on a Back keeps every history entry (${end})`, async ({ page }) => {
    const { merged } = await mergeBetweenOtherEntries(page, 'typed');
    await page.evaluate(
      ([twice, late]) => {
        const { __releaseMerge } = window as unknown as { __releaseMerge: () => void };
        const go = history.go.bind(history);
        if (late) history.go = (by) => void setTimeout(go, 70, by);
        addEventListener('popstate', () => __releaseMerge(), { once: true });
        history.back();
        if (twice) history.back();
      },
      [end.startsWith('after two'), end.endsWith('late')],
    );
    await expect(page.getByTestId('merge-cover')).toBeHidden();
    await expect.poll(() => entries(page)).toEqual(merged);
    await expect(page.getByRole('button', { name: /Confirm cast and design voices/i })).toBeVisible();
  });

/* Entries without a count that are older than the page load. */
async function backDuringAMerge(page: Page) {
  const asked: string[] = [];
  page.on('dialog', (dialog) => {
    asked.push(dialog.type());
    void dialog.accept();
  });
  await mark(page);
  await bookToConfirm(page);
  await pickMarcus(page);
  await holdMerge(page);
  await page.getByRole('button', { name: /^Merge$/i }).click();
  await answerLastVoice(page);
  await expect(page.getByTestId('merge-cover')).toBeVisible();
  const held = await entries(page);
  await countMoves(page);
  await page.evaluate(() => history.back());
  await expect.poll(() => moves(page)).toBe(2);
  expect(await entries(page)).toEqual(held);
  await expect(page.getByTestId('merge-cover')).toBeVisible();

  await releaseMerge(page);
  await expect(page.getByTestId('merge-cover')).toBeHidden();
  const book = held.urls[held.at].replace('?profile=eliza', '');
  await expect.poll(() => entries(page)).toEqual({ ...held, urls: put(held.urls, 1, book) });
  await expect(page.getByRole('button', { name: /Confirm cast and design voices/i })).toBeVisible();
  expect(asked).toEqual([]);
}

/* 1.18.0 left such entries behind its plain links; its update card reloads the tab. */
for (const [old, api] of [
  [1, true],
  [2, true],
  [1, false],
] as const)
  test(`back during a merge in a tab from before the update (${old} old, ${api ? 'with' : 'without'} the Navigation API)`, async ({ page }) => {
    if (!api) await removeNavigationApi(page);
    await page.goto('/');
    await page.evaluate((n) => {
      for (let i = 0; i < n; i++) history.pushState(null, '', '#/');
    }, old);
    await page.reload();
    await backDuringAMerge(page);
  });

test('back during a merge after an address typed while the app was loading', async ({ page }) => {
  let load = () => {};
  const typed = new Promise<void>((resolve) => (load = resolve));
  await page.route('**/src/main.tsx*', async (route) => {
    await typed;
    await route.continue();
  });
  await page.goto('/#/', { waitUntil: 'commit' });
  await typeAddress(page, '#/stats');
  load();
  await page.getByRole('button', { name: 'Castwright — home' }).click();
  await backDuringAMerge(page);
});
