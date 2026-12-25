import { test, expect } from '@playwright/test';
import { waitForRouteReady } from './helpers';

/**
 * #6259 — on a preset project, Assign pins exactly the voice named on the card
 * for the character it is tapped onto, and the row then names that voice.
 *
 * Why browser-level: the voice card → tap-to-assign → assignPresetFlow → api →
 * cast mirror → row voice line path crosses the library panel, the cast view and
 * the persistence flush.
 */

test.describe('cast view → Assign pins the preset voice on the card', () => {
  test('names the card voice on the row, for two characters with other voices', async ({
    page,
  }) => {
    /* No persist:ui seed — the project starts on Kokoro, a preset engine. */
    await page.goto('/#/books/ns/cast');
    await waitForRouteReady(page);

    /* A series book opens the library on "Series"; Eliza is this book's own. */
    await page.getByRole('button', { name: 'This book', exact: true }).click();
    const assign = page.getByRole('button', {
      name: 'Assign Eliza Gray to a character',
      exact: true,
    });
    const card = page.locator('div.group').filter({ has: assign });
    const cardLine = await card.getByText(/^Voice · /).innerText();
    const voiceName = cardLine.replace('Voice · ', '').trim();
    expect(voiceName).toBe('Kore');

    const assignTo = async (rowId: string, name: string) => {
      await assign.click();
      await page.getByTestId(rowId).getByText(name, { exact: true }).first().click();
      await expect(page.getByTestId('tap-assign-banner')).toBeHidden();
    };

    const marcus = page.getByTestId('cast-row-marcus');
    /* With no pick the row names its own automatic Kokoro voice, not its card's Gemini one. */
    const autoVoice = /[ab][fm]_[a-z]+/;
    await expect(marcus).toContainText(autoVoice);
    await assignTo('cast-row-marcus', 'Marcus the Cook');
    await expect(marcus).toContainText(voiceName);
    await expect(marcus).not.toContainText(autoVoice);

    const halloran = page.getByTestId('cast-row-halloran');
    await expect(halloran).toContainText(autoVoice);
    await assignTo('cast-row-halloran', 'Captain Halloran');
    await expect(halloran).toContainText(voiceName);
    await expect(halloran).not.toContainText(autoVoice);
  });
});
