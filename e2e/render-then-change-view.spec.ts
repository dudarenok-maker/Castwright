/* #5609 — a render started with the page's own buttons, then a change of view:
   the page must not show what it knew before the render. No store access and no
   reload after the first load. The fake clock stands in for the waiting. */
import { test, expect, type Page } from '@playwright/test';
import { confirmTierPromptIfPresent, goToConfirm, waitForRouteReady } from './helpers';

test.describe.configure({ mode: 'serial' });

/* One mock chapter renders in 50 ticks of 1.2 s. */
const RENDER_MS = 75_000;
const CHAPTER = 'Casting Off';

async function openGenerateView(page: Page): Promise<void> {
  await page.clock.install();
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Start a new book/i }).first()).toBeVisible({
    timeout: 10_000,
  });
  await page.goto('/#/books/cc/generate');
  await waitForRouteReady(page);
  await expect(page.getByText(CHAPTER).first()).toBeVisible({ timeout: 10_000 });
  await page.evaluate(() => {
    (window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
  });
}

const expectNoReload = async (page: Page) =>
  expect(
    await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument),
  ).toBe(true);

async function startChapterOne(page: Page): Promise<void> {
  await page.getByText(CHAPTER).first().click();
  await page.getByTestId('chapter-row-1-generate').click();
  await confirmTierPromptIfPresent(page);
  await expect(page.getByTestId('chapter-row-1-generate')).toHaveCount(0);
  await page.clock.runFor(5_000);
  await expect(page.getByRole('button', { name: 'Regenerate this chapter' })).toHaveCount(0);
}

async function waitUntilRendered(page: Page): Promise<void> {
  await page.clock.runFor(RENDER_MS);
}

const tab = (page: Page, name: 'Cast' | 'Generate' | 'Listen') =>
  page.getByRole('button', { name, exact: true }).first();

async function openFixAudio(page: Page): Promise<void> {
  await page.getByTestId('cast-row-eliza_cc').click();
  await page.getByRole('button', { name: /Fix Eliza.*audio \(loudness \/ re-record\)/i }).click();
}

async function expectChapterOffered(page: Page): Promise<void> {
  const dialog = page.getByRole('dialog').filter({ hasText: 'Fix audio' }).last();
  await expect(dialog.getByText(CHAPTER)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Apply to 1 chapter' })).toBeEnabled();
}

test('a chapter generated here is offered by Fix audio on Cast', async ({ page }) => {
  test.setTimeout(150_000);
  await openGenerateView(page);
  await startChapterOne(page);
  await waitUntilRendered(page);
  await expect(page.getByRole('button', { name: 'Regenerate this chapter' })).toBeVisible();

  await tab(page, 'Cast').click();
  await openFixAudio(page);
  await expectChapterOffered(page);
  await expectNoReload(page);
});

test('a chapter that finishes after leaving the Generate view is offered', async ({ page }) => {
  test.setTimeout(150_000);
  await openGenerateView(page);
  await startChapterOne(page);

  await tab(page, 'Cast').click();
  await expect(page.getByTestId('cast-row-eliza_cc')).toBeVisible();
  await waitUntilRendered(page);
  await openFixAudio(page);
  await expectChapterOffered(page);
  await expectNoReload(page);
});

test('a chapter that finishes while another book is open is offered on return', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await openGenerateView(page);
  await startChapterOne(page);

  /* Address changes only, as A114 did: nothing reloads. The mock library card
     of this book leads to Confirm cast whatever has been rendered. */
  await page.goto('/#/books/sb/listen');
  await expect(page.getByText(/Solway Bay/i).first()).toBeVisible();
  await waitUntilRendered(page);

  await page.goto('/#/books/cc/generate');
  await expect(page.getByText(CHAPTER).first()).toBeVisible();
  await tab(page, 'Cast').click();
  await openFixAudio(page);
  await expectChapterOffered(page);
  await expectNoReload(page);
});

test('a second take is in the status menu and opens after a change of view', async ({ page }) => {
  test.setTimeout(150_000);
  await openGenerateView(page);
  const arrivedAt = await page.evaluate(() => Date.now());
  await startChapterOne(page);
  await waitUntilRendered(page);

  await tab(page, 'Cast').click();
  await openFixAudio(page);
  /* Go to just after a round of the 30 s check, so that the next round is far
     off and cannot be what shows the take. */
  const since = (await page.evaluate(() => Date.now())) - arrivedAt;
  await page.clock.runFor(30_000 - (since % 30_000) + 2_000);
  await page.getByRole('button', { name: 'Apply to 1 chapter' }).click();
  await page.clock.runFor(2_000);
  await page.getByRole('button', { name: 'Close' }).last().click();
  await page.getByRole('button', { name: 'Close' }).last().click();

  await tab(page, 'Listen').click();
  await expect(page).toHaveURL(/#\/books\/cc\/listen/);
  await page.getByTestId('status-pill').click();
  const open = page
    .getByTestId('status-popover-revisions')
    .getByRole('button', { name: /\d+ revisions?/i });
  await expect(open).toBeVisible();
  await open.click();
  const player = page.getByTestId('revision-diff-player');
  await expect(player).toBeVisible();
  await expect(player.getByText(/Rendering new take/i)).toHaveCount(0);
  await expectNoReload(page);
});

/* The server sends chapter rows with no speaker names; they come from the
   sentences. The canned rows name everyone, which would hide a missing name,
   so serve them without names, unrendered, and with Marcus saying nothing. */
async function serveRowsAsTheServerDoes(page: Page): Promise<void> {
  const rewrite = (file: string, edit: (body: string) => string) =>
    page.route(`**/src/data/${file}.ts*`, async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const edited = edit(body);
      expect(edited, `${file} fixture was not rewritten`).not.toBe(body);
      await route.fulfill({ response, body: edited });
    });
  await rewrite('sentences', (body) =>
    body.replace(/characterId: (["'])marcus\1/g, 'characterId: "narrator"'),
  );
  await rewrite('chapters', (body) =>
    body
      .replace(/characters: \{[^}]*\}/g, 'characters: {}')
      .replace(/state: (["'])(done|in_progress|failed)\1/g, 'state: "queued"')
      .replace(/progress: [0-9.]+/g, 'progress: 0'),
  );
}

test('a line moved to a new speaker before the render is offered to them', async ({ page }) => {
  test.setTimeout(180_000);
  await serveRowsAsTheServerDoes(page);
  await page.clock.install();
  await goToConfirm(page);
  await waitForRouteReady(page);
  await page.getByRole('button', { name: /Confirm cast and design voices/i }).click();
  await expect(page).toHaveURL(/#\/books\/.+\/cast/);
  await waitForRouteReady(page);
  await page.evaluate(() => {
    (window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
  });

  /* Every line of Eliza's goes to Marcus. */
  await page.getByTestId('cast-row-eliza').click();
  await page.getByRole('button', { name: /^Reassign lines/i }).click();
  const reassign = page.getByRole('dialog', { name: 'Reassign lines' });
  await reassign.getByRole('button', { name: 'Select all', exact: true }).click();
  await reassign.getByLabel(/reassign to/i).selectOption('marcus');
  await reassign.getByRole('button', { name: /^Reassign \d+ lines?$/i }).click();
  await page
    .getByRole('alertdialog', { name: /Confirm reassignment/i })
    .getByRole('button', { name: 'Confirm', exact: true })
    .click();
  await expect(page.getByText(/Reassigned \d+ lines? to Marcus/i)).toBeVisible();
  /* Closes the profile drawer behind the modal. */
  await page.mouse.click(80, 200);

  await page.getByRole('button', { name: 'Generate', exact: true }).first().click();
  await waitForRouteReady(page);
  await page.getByText('What the Captain Knew').first().click();
  await page.getByTestId('chapter-row-3-generate').click();
  await confirmTierPromptIfPresent(page);
  await page.clock.runFor(5_000);
  await waitUntilRendered(page);
  await expect(
    page.getByRole('button', { name: 'Regenerate this chapter' }).first(),
  ).toBeVisible();

  await tab(page, 'Cast').click();
  const fixAudio = page.getByRole('dialog').filter({ hasText: 'Fix audio' }).last();
  await page.getByTestId('cast-row-marcus').click();
  await page.getByRole('button', { name: /audio \(loudness \/ re-record\)/i }).click();
  await expect(fixAudio.getByText('What the Captain Knew')).toBeVisible();
  await fixAudio.getByRole('button', { name: /^(Cancel|Close)$/ }).last().click();
  await page.mouse.click(80, 200);

  await page.getByTestId('cast-row-eliza').click();
  await page.getByRole('button', { name: /audio \(loudness \/ re-record\)/i }).click();
  await expect(fixAudio.getByText(/Eliza has no rendered chapters yet/)).toBeVisible();
  await expectNoReload(page);
});

/* A view's code loads on first use, and the address bar moves before the view does. */
test('a view picked while the previous one is still loading stays picked', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = 0;
  await page.route('**/src/views/listen.tsx*', async (route) => {
    asked += 1;
    await held;
    await route.continue();
  });
  await page.goto('/#/books/cc/cast');
  await expect(page.getByTestId('cast-row-eliza_cc')).toBeVisible({ timeout: 10_000 });

  await tab(page, 'Listen').click();
  await expect(page).toHaveURL(/#\/books\/cc\/listen/);
  await expect.poll(() => asked).toBeGreaterThan(0);
  await tab(page, 'Cast').click();
  const loaded = page.waitForResponse(/\/src\/views\/listen\.tsx/);
  release();
  await loaded;
  /* Time for the late view to render, which is what moved the page back. */
  await page.waitForTimeout(1_000);

  await expect(page).toHaveURL(/#\/books\/cc\/cast/);
  await expect(page.getByTestId('cast-row-eliza_cc')).toBeVisible();
});
