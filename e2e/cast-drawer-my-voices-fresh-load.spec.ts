import { test, expect } from '@playwright/test';
import { waitForRouteReady } from './helpers';

/**
 * #5053 — the Cast profile drawer's "Or use a voice from My voices" picker
 * must offer the library on a fresh load, with NO prior visit to the
 * `#/voices` "My voices" tab. The drawer fetches the voice library on mount
 * when the slice is idle.
 *
 * Browser-level because the bug lived across the router / redux / drawer-mount
 * seams: it only shows when a full page load lands straight on the Cast view,
 * so nothing else has had a chance to hydrate the slice.
 *
 * `marcus` (book `ns`) starts with no `ttsEngine` and no `overrideTtsVoices`,
 * so he has no library assignment and no pending slot that could trigger a
 * fetch on its own. Fixtures: `lib-pinned` and `lib-cloned-demo`
 * (`src/mocks/voice-library.ts`).
 */
test('the My voices picker offers the library on a fresh Cast load', async ({ page }) => {
  test.setTimeout(150_000);

  await page.goto('/#/books/ns/cast');
  await waitForRouteReady(page);
  /* Same cold-chunk budgets as voice-library-unassign.spec.ts. */
  await expect(page.locator('[data-tour-id="cast-roster"]')).toBeVisible({ timeout: 40_000 });
  await expect(page.getByTestId('cast-row-marcus')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('cast-row-marcus').click();

  const drawer = page.locator('[data-tour-id="profile-drawer"]');
  await expect(drawer).toBeVisible({ timeout: 10_000 });
  await drawer.getByLabel('Voice engine for this character').selectOption('coqui');

  await expect(drawer.getByTestId('profile-drawer-my-voice-lib-pinned')).toBeVisible({
    timeout: 10_000,
  });
  await expect(drawer.getByTestId('profile-drawer-my-voice-lib-cloned-demo')).toBeVisible({
    timeout: 10_000,
  });
});
