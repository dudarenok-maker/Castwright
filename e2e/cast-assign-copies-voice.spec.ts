import { test, expect } from '@playwright/test';
import { waitForRouteReady } from './helpers';

/**
 * #6243 — on a Qwen project, Assign copies the source's designed voice onto the
 * target: the row reads "Designed", and assigning again asks before replacing.
 *
 * Why browser-level: the voice card → tap-to-assign → copyVoiceFlow → api →
 * mirrorCopiedVoice → status pill path crosses the library panel, the cast
 * view, the persistence flush and the confirm dialog.
 */

test.describe('cast view → Assign copies the voice', () => {
  test('assigns a designed voice, then keeps or replaces it on a second Assign', async ({
    page,
  }) => {
    /* Project on Qwen before the app boots. MERGE into the persisted blob —
       same pattern as cast-variant-design.spec.ts. */
    await page.addInitScript(() => {
      const raw = window.localStorage.getItem('persist:ui');
      const blob = raw ? (JSON.parse(raw) as Record<string, string>) : {};
      blob.ttsModelKey = JSON.stringify('qwen3-tts-0.6b');
      blob.ttsModelKeyExplicit = JSON.stringify(true);
      window.localStorage.setItem('persist:ui', JSON.stringify(blob));
    });

    await page.goto('/#/books/ns/cast');
    await waitForRouteReady(page);

    const row = page.getByTestId('cast-row-marcus');
    const assign = page.getByRole('button', {
      name: 'Assign Eliza Gray to a character',
      exact: true,
    });
    /* A series book opens the library on "Series"; Eliza is this book's own. */
    await page.getByRole('button', { name: 'This book', exact: true }).click();
    const assignToMarcus = async () => {
      await assign.click();
      await row.getByText('Marcus the Cook', { exact: true }).first().click();
    };

    await expect(row.getByText('Needs voice', { exact: true })).toBeVisible();

    await assignToMarcus();
    await expect(row.getByText('Designed', { exact: true })).toBeVisible();

    const dialog = page.getByRole('dialog', { name: "Replace Marcus the Cook's voice?" });

    await assignToMarcus();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Keep current voice' }).click();
    await expect(dialog).toBeHidden();
    await expect(row.getByText('Designed', { exact: true })).toBeVisible();

    await assignToMarcus();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Replace voice' }).click();
    await expect(dialog).toBeHidden();
    await expect(row.getByText('Designed', { exact: true })).toBeVisible();
  });
});
