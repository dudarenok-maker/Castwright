/* #6933 — a refused merge in the cast view says why, keeps the suggestion card, and keeps a
 * line edited before it. The refusal comes through `window.__mockMergeHold`.
 *
 * Why browser-level: the edit must survive two route changes and the page lock around the
 * merge, in one live page.
 */

import { test, expect } from '@playwright/test';
import { goToConfirm, confirmCastAndReachManuscript, openChapter3 } from './helpers';

const SENTENCE =
  "Castwright could not read this book's sentences, so nothing was changed. Try again in a moment.";

test('a refused merge shows the reason and keeps the line edit', async ({ page }) => {
  await goToConfirm(page);
  await confirmCastAndReachManuscript(page);
  await openChapter3(page);
  const manuscript = new URL(page.url()).hash;

  /* Give the first line to another speaker. */
  const line = page.locator('[data-sentence-id]').first();
  const id = await line.getAttribute('data-sentence-id');
  const segment = page.locator(`[data-sentence-id="${id}"]`).locator('xpath=../..');
  await expect(segment).not.toContainText('Captain Halloran');
  await segment.hover();
  await segment.getByRole('button', { name: /^Reassign$/ }).click();
  const picker = page.getByRole('dialog', { name: /Reassign speaker/i });
  await picker.getByPlaceholder('Search character…').fill('Halloran');
  await picker.getByRole('option').first().click();
  await expect(segment).toContainText('Captain Halloran');

  await page.evaluate((to) => void (location.hash = to), manuscript.replace(/manuscript.*/, 'cast'));
  const cards = page.getByTestId('merge-suggestion-card');
  await expect(cards).toHaveCount(2);
  await page.evaluate((sentence) => {
    const refused = Promise.reject(
      Object.assign(new Error(sentence), { code: 'sentences_unreadable' }),
    );
    refused.catch(() => {});
    (window as unknown as { __mockMergeHold?: Promise<void> }).__mockMergeHold = refused;
  }, SENTENCE);
  await cards.first().getByTestId('merge-suggestion-merge').click();

  await expect(page.getByText(SENTENCE)).toBeVisible();
  await expect(cards).toHaveCount(2);

  await page.evaluate((to) => void (location.hash = to), manuscript);
  await openChapter3(page);
  await expect(segment).toContainText('Captain Halloran');
});
