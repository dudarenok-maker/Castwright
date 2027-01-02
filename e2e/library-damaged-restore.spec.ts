/* #7012 — a damaged book is restored from the library and then opens. The mock
 * library has one such book, with two snapshots. */

import { test, expect } from '@playwright/test';

test('a damaged card restores a snapshot, and the book opens', async ({ page }) => {
  await page.goto('/');
  const card = page.getByRole('article').filter({ hasText: 'The Salt Ledger' });
  await expect(card.getByText('Damaged', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(card.getByText(/can't read this book's main file/)).toBeVisible();

  await card.getByRole('button', { name: 'Restore a snapshot' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('listitem')).toHaveCount(2);
  await dialog.getByRole('listitem').first().getByRole('button', { name: /^Restore the snapshot from / }).click();
  await expect(dialog).toContainText('Restore the snapshot from');
  await dialog.getByRole('button', { name: 'Restore' }).click();

  await expect(card.getByText('Damaged', { exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: 'The Salt Ledger' }).click();
  await expect(page).toHaveURL(/#\/books\/salt-ledger\/listen/);
  await expect(page.getByText('The First Entry').first()).toBeVisible({ timeout: 10_000 });
});
