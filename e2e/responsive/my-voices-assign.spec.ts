import { test, expect, type Locator, type Page } from '@playwright/test';
import { waitForRouteReady } from '../helpers';

/**
 * #4948 (plan 312) — Assign on a My voices card: pick a book, pick a character,
 * answer the server's question, then check the books' Cast views.
 *
 * Why browser-level: card → dialog → assignLibraryVoiceFlow → api → cast mirror
 * → Cast view crosses three routes, and the dialog has to fit a phone, a tablet
 * and a desktop with 44 px controls on touch.
 *
 * Mock fixtures: only "The Northern Star" (ns) has both a pickable status and a
 * readable cast. "Carrick's Compass" (cc) is `cast_pending` in the library, so
 * it is the disabled book, and it holds "Eliza" for the series cases: renaming
 * ns's "Eliza Gray" to "Eliza" makes them the same person.
 */

const VOICE = 'lib-used';
const VOICE_SLOT = `qwen-${VOICE}`;

async function boot(page: Page, modelKey: 'qwen3-tts-0.6b' | 'kokoro-v1') {
  /* MERGE into the persisted blob, before the app boots. */
  await page.addInitScript((key) => {
    const raw = window.localStorage.getItem('persist:ui');
    const blob = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    blob.ttsModelKey = JSON.stringify(key);
    blob.ttsModelKeyExplicit = JSON.stringify(true);
    window.localStorage.setItem('persist:ui', JSON.stringify(blob));
  }, modelKey);
}

/* Every goto after the first is a hash change, so the mock's casts survive it. */
async function openCast(page: Page, bookId: 'ns' | 'cc') {
  await page.goto(`/#/books/${bookId}/cast`);
  await waitForRouteReady(page);
}

/* The Cast view is a table from `md` up and a stack of cards below it; only the
   table's rows carry a test id. */
function castRow(page: Page, characterId: string, name: string): Locator {
  if (page.viewportSize()!.width >= 768) return page.getByTestId(`cast-row-${characterId}`);
  return page
    .locator('div.md\\:hidden > div')
    .filter({ has: page.getByText(name, { exact: true }) });
}

async function openPicker(page: Page): Promise<Locator> {
  await page.goto('/#/voices');
  await waitForRouteReady(page);
  const card = page.getByTestId(`voice-library-assign-${VOICE}`);
  if (!(await card.isVisible())) {
    await page.getByRole('button', { name: /^My voices/ }).click();
  }
  await card.click();
  const dialog = page.getByTestId('assign-voice-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

/** The control is wholly on screen, its label is not clipped, and on touch it is
    at least 44 px each way. */
async function expectUsable(page: Page, control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const viewport = page.viewportSize()!;
  /* Polled: the dialog fades in. */
  await expect(async () => {
    const box = (await control.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5);
    expect(await control.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    if (test.info().project.use.hasTouch) {
      expect(box.width).toBeGreaterThanOrEqual(43.5);
      expect(box.height).toBeGreaterThanOrEqual(43.5);
    }
  }).toPass({ timeout: 5_000 });
}

/** Every button and choice the dialog shows now. */
async function expectAllUsable(page: Page, dialog: Locator) {
  const controls = dialog.locator('button, label');
  await expect(controls.first()).toBeVisible();
  for (const control of await controls.all()) await expectUsable(page, control);
}

async function pickCharacter(page: Page, dialog: Locator, characterId: string) {
  await dialog.getByTestId('assign-book-ns').click();
  const character = dialog.getByTestId(`assign-character-${characterId}`);
  await expect(character).toBeVisible();
  await expectAllUsable(page, dialog);
  await character.click();
}

async function expectAssigned(page: Page, dialog: Locator, name: string) {
  await expect(dialog.getByTestId('assign-done')).toContainText(`is now the voice of ${name}.`);
  await expectAllUsable(page, dialog);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
}

async function renameElizaGray(page: Page) {
  await openCast(page, 'ns');
  await castRow(page, 'eliza', 'Eliza Gray')
    .getByText('Eliza Gray', { exact: true })
    .first()
    .click();
  const drawer = page.getByRole('dialog', { name: / profile$/ });
  await drawer.getByRole('button', { name: 'Rename character' }).click();
  const input = drawer.getByRole('textbox', { name: 'Character name' });
  await input.fill('Eliza');
  await input.press('Enter');
  await expect(drawer.getByRole('heading', { name: 'Eliza', exact: true })).toBeVisible();
}

test.describe('My voices card → Assign', () => {
  /* Each test cold-loads two or three lazy routes; under parallel load that
     alone can pass the 30 s default. */
  test.describe.configure({ timeout: 90_000 });

  test('lists a book that cannot be picked, with its reason', async ({ page }) => {
    await boot(page, 'qwen3-tts-0.6b');
    const dialog = await openPicker(page);

    const blocked = dialog.getByTestId('assign-book-cc');
    await expect(blocked).toHaveAttribute('aria-disabled', 'true');
    await expect(dialog.getByTestId('assign-book-reason-cc')).toHaveText('Cast not confirmed yet');
    await expectAllUsable(page, dialog);

    /* `force`: Playwright will not click an aria-disabled control by itself. */
    await blocked.click({ force: true });
    await expect(dialog.getByText('Which book?')).toBeVisible();
  });

  test('assigns at once to a character with no voice', async ({ page }) => {
    await boot(page, 'qwen3-tts-0.6b');
    await openCast(page, 'ns');
    const row = castRow(page, 'marcus', 'Marcus the Cook');
    await expect(row.getByText('Needs voice', { exact: true })).toBeVisible();

    const dialog = await openPicker(page);
    await pickCharacter(page, dialog, 'marcus');
    await expectAssigned(page, dialog, 'Marcus the Cook');

    await openCast(page, 'ns');
    await expect(row).toContainText(VOICE_SLOT);
  });

  test('asks before switching a Kokoro character to Qwen', async ({ page }) => {
    await boot(page, 'kokoro-v1');
    await openCast(page, 'ns');
    const row = castRow(page, 'marcus', 'Marcus the Cook');
    await expect(row).not.toContainText('Qwen');

    const dialog = await openPicker(page);
    await pickCharacter(page, dialog, 'marcus');
    await expect(dialog.getByTestId('assign-question')).toContainText(
      'will switch Marcus the Cook',
    );
    await expectAllUsable(page, dialog);
    await dialog.getByTestId('assign-confirm').click();
    await expectAssigned(page, dialog, 'Marcus the Cook');

    await openCast(page, 'ns');
    await expect(row).toContainText('Qwen');
    await expect(row).toContainText(VOICE_SLOT);
  });

  for (const { series, choice, otherBookChanges } of [
    { series: 'book', choice: 'Only this book', otherBookChanges: false },
    { series: 'all', choice: 'All books in the series', otherBookChanges: true },
  ]) {
    test(`assigns a series character with "${choice}"`, async ({ page }) => {
      await boot(page, 'qwen3-tts-0.6b');
      await renameElizaGray(page);

      const dialog = await openPicker(page);
      await pickCharacter(page, dialog, 'eliza');
      const question = dialog.getByTestId('assign-question');
      await expect(question).toContainText("Eliza is also in Carrick's Compass");
      await expectAllUsable(page, dialog);

      const confirm = dialog.getByTestId('assign-confirm');
      await expect(confirm).toHaveAttribute('aria-disabled', 'true');
      await dialog.getByTestId(`assign-series-${series}`).check();
      await expect(confirm).not.toHaveAttribute('aria-disabled', 'true');
      await expectAllUsable(page, dialog);
      await confirm.click();
      await expectAssigned(page, dialog, 'Eliza');

      await openCast(page, 'ns');
      await expect(castRow(page, 'eliza', 'Eliza')).toContainText(VOICE_SLOT);

      await openCast(page, 'cc');
      const other = castRow(page, 'eliza_cc', 'Eliza');
      await expect(other).toContainText('Eliza');
      if (otherBookChanges) await expect(other).toContainText(VOICE_SLOT);
      else await expect(other).not.toContainText(VOICE_SLOT);
    });
  }
});
