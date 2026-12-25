import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToConfirm, waitForConfirmViewReady, waitForRouteReady, stubAccountModelProbes } from './helpers';

/**
 * #6222 — who writes the voice descriptions: the note under the Gemini key field in first-run
 * setup, its change when a key is saved, and the line where a design starts on the cast page.
 * The phone and tablet projects only run `e2e/responsive/`, so the three widths are set here.
 */

const WIDTHS = [
  { name: 'phone', width: 375, height: 812 },
  { name: 'tablet', width: 834, height: 1194 },
  { name: 'desktop', width: 1280, height: 800 },
];

const ALSO_WRITES =
  'Without a Gemini key, Ollama, qwen3.5:4b also writes the short description behind each designed voice. You can add a key at any time.';
const NOT_SET_UP =
  'Without a Gemini key, the model you set up for analysis also writes the short description behind each designed voice. Until one works, Castwright cannot write descriptions.';
const GEMINI_WRITES =
  "With this key, Gemini writes the short description behind each designed voice. For that, the character's name, profile and up to six of their lines are sent to Google, even if your books are analysed by a local model. To change this, set Persona generation engine in Advanced settings.";
const FALLBACK =
  'If the local model or endpoint cannot be reached during analysis, chapter text is sent to Google too. You can turn that off under Analyzer fallback in Advanced settings.';

/* The element lies inside the viewport's width and none of its text is cut off. */
async function expectFits(page: Page, el: Locator) {
  await el.scrollIntoViewIfNeeded();
  const box = await el.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(0);
}

/* A placeholder wider than its field is cut off; scrollWidth does not see it. */
async function expectPlaceholderFits(input: Locator) {
  const spare = await input.evaluate((el: HTMLInputElement) => {
    const style = getComputedStyle(el);
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = `${style.fontSize} ${style.fontFamily}`;
    const room = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return room - ctx.measureText(el.placeholder).width;
  });
  expect(spare).toBeGreaterThanOrEqual(0);
}

async function shoot(page: Page, el: Locator, file: string) {
  await el.evaluate((n) => n.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: test.info().outputPath(file), animations: 'disabled' });
}

for (const size of WIDTHS) {
  test.describe(`voice description writer, ${size.name} width`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test.beforeEach(async ({ page }) => {
      await stubAccountModelProbes(page);
    });

    test('setup without a key names the writer; saving a key switches to the Gemini note', async ({ page }) => {
      await page.goto('/#/setup');
      await page.getByTestId('setup-summary-row-analyzer').click();
      const note = page.getByTestId('persona-writer-note');
      await expect(note).toHaveText(ALSO_WRITES);
      await shoot(page, note, `setup-no-key-${size.name}.png`);
      await expectFits(page, note);

      const keyField = page.getByLabel('Gemini API key', { exact: true });
      await expectPlaceholderFits(keyField);
      await keyField.fill('not-a-real-key');
      await page.getByRole('button', { name: 'Save key' }).click();
      await expect(note.locator('p')).toHaveText([GEMINI_WRITES, FALLBACK]);
      await expectPlaceholderFits(keyField);
      await shoot(page, note, `setup-key-saved-${size.name}.png`);
      await expectFits(page, note);
    });

    test('setup with no working analyzer says descriptions cannot be written yet', async ({ page }) => {
      await page.goto('/#/?setup=notready');
      await expect(page.getByText(/step 1 of 8/i)).toBeVisible();
      const next = page.getByRole('button', { name: /^next$/i });
      await next.click();
      await next.click();
      const note = page.getByTestId('persona-writer-note');
      await expect(note).toHaveText(NOT_SET_UP);
      await shoot(page, note, `setup-not-ready-${size.name}.png`);
      await expectFits(page, note);
    });

    test('the cast page scope picker names the writer', async ({ page }) => {
      await page.addInitScript(() => {
        const raw = window.localStorage.getItem('persist:ui');
        const blob = raw ? (JSON.parse(raw) as Record<string, string>) : {};
        blob.ttsModelKey = JSON.stringify('qwen3-tts-0.6b');
        blob.ttsModelKeyExplicit = JSON.stringify(true);
        window.localStorage.setItem('persist:ui', JSON.stringify(blob));
      });
      await goToConfirm(page);
      await waitForConfirmViewReady(page);
      await page.getByRole('button', { name: /Confirm cast and design voices/i }).click();
      await expect(page).toHaveURL(/#\/books\/.+\/(manuscript|cast|generate|listen)$/, { timeout: 10_000 });
      const bookId = page.url().match(/#\/books\/([^/]+)\//)?.[1];
      await page.goto(`/#/books/${bookId}/cast`);
      await waitForRouteReady(page);

      await page.getByTestId('design-full-cast').click();
      const line = page.getByTestId('persona-writer-line');
      await expect(line).toHaveText('Voice descriptions: Ollama, qwen3.5:4b');
      await shoot(page, line, `cast-picker-${size.name}.png`);
      await expectFits(page, page.getByTestId('design-scope-picker'));
      await expectFits(page, line);
    });
  });
}
