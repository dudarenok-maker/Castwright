/* Model Manager → dual-model TTS flag + Qwen install card e2e.
 *
 * Pins two in-browser surfaces in the Model Manager:
 *   - the "Keep both voice engines loaded (dual-model mode)" checkbox in
 *     the Voice engine section (off by default, toggleable, Save-persisted)
 *   - the Qwen3-TTS install card inside the Installed models section
 *
 * Mock-mode persistence: the dev server runs with VITE_USE_MOCKS=true, so
 * PUT /api/user/settings is fulfilled in-memory by the mock api layer
 * (`mockPutUserSettings`, which echoes dualModelEnabled back) and the
 * slice rehydrates from the response within the same JS context. The
 * real-backend round-trip is locked by the server unit tests + the slice
 * unit tests independently. */

import { test, expect } from '@playwright/test';
import { waitForRouteReady, stubAccountModelProbes } from './helpers';

/* Run this file's tests sequentially (not across parallel workers): the
   Model Manager view is heavy and its mount-time probes flake under contention.
   Matches account-models.spec.ts. */
test.describe.configure({ mode: 'serial' });

/* Stub the raw-fetch install probes so the Model Manager view renders a
   deterministic not-installed state regardless of whether a real backend is
   live on :8080 (the proxy target) — see stubAccountModelProbes. */
test.beforeEach(async ({ page }) => {
  await stubAccountModelProbes(page);
});

async function readAccountSlice(page: import('@playwright/test').Page) {
  return await page.evaluate(() => {
    const w = window as unknown as { __store__: { getState: () => unknown } };
    const state = w.__store__.getState() as { account: Record<string, unknown> };
    return state.account;
  });
}

test.describe('Model Manager — dual-model TTS flag', () => {
  test('renders the dual-model checkbox unchecked by default', async ({ page }) => {
    await page.goto('/#/models');
    await waitForRouteReady(page);

    const checkbox = page.getByTestId('account-dual-model-enabled');
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();
  });

  test('toggling the checkbox + Save round-trips through the slice', async ({ page }) => {
    await page.goto('/#/models');
    await waitForRouteReady(page);

    const checkbox = page.getByTestId('account-dual-model-enabled');
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();

    await checkbox.check();
    await expect(checkbox).toBeChecked();

    await page.getByRole('button', { name: /save changes/i }).click();
    await expect(page.getByText(/^saved\.$/i)).toBeVisible({ timeout: 5_000 });

    /* The mock putUserSettings echoes dualModelEnabled back and the slice
       rehydrates from the response — the saved flag lands without a reload. */
    await expect
      .poll(async () => {
        const s = await readAccountSlice(page);
        return s.dualModelEnabled;
      })
      .toBe(true);

    await expect(checkbox).toBeChecked();
  });

  /* #2639 — a chosen voice engine URL can be saved and then cleared again by
     blanking the field. Mock mode keeps settings in memory, so no reload. */
  test('the Voice engine URL saves a choice and clears it by saving blank', async ({ page }) => {
    await page.goto('/#/models');
    await waitForRouteReady(page);

    const field = page.getByTestId('account-sidecar-url');
    const save = page.getByRole('button', { name: /save changes/i });

    await field.fill('http://localhost:9000');
    await save.click();
    await expect(field).toHaveValue('http://localhost:9000/');

    await field.fill('');
    await save.click();
    await expect
      .poll(async () => {
        const s = await readAccountSlice(page);
        return s.sidecarUrl;
      })
      .toBeNull();
    await expect(page.getByTestId('sidecar-url-invalid')).toHaveCount(0);
    await expect(field).toHaveValue('');
    await expect(field).toHaveAttribute('placeholder', /^Automatic \(/);
  });
});

/* #5127 — the analysis model picker can show, leave and return to Automatic. */
test.describe('Model Manager — analysis model picker', () => {
  test('goes Automatic → a model → Automatic, saved each way', async ({ page }) => {
    await page.goto('/#/models');
    await waitForRouteReady(page);

    const select = page.getByTestId('account-default-analysis-model');
    const selected = select.locator('option:checked');
    const save = page.getByRole('button', { name: /save changes/i });
    const saved = async () => (await readAccountSlice(page)).defaultAnalysisModel;

    await expect(select).toHaveValue('');
    await expect(selected).toHaveText(/^Automatic \(/);

    const model = await select.locator('optgroup option').first().getAttribute('value');
    expect(model).toBeTruthy();
    await select.selectOption(model!);
    await save.click();
    await expect.poll(saved).toBe(model);
    await expect(select).toHaveValue(model!);

    await select.selectOption('');
    await save.click();
    await expect.poll(saved).toBeNull();
    await expect(select).toHaveValue('');
    await expect(selected).toHaveText(/^Automatic/);
  });
});

test.describe('Model Manager — Qwen install (per-row)', () => {
  test('opens the in-app Qwen3-TTS installer from its inventory row', async ({ page }) => {
    await page.goto('/#/models');
    await waitForRouteReady(page);

    /* fs-23 follow-up: the installer is no longer a passive bottom card — it
       expands from the Qwen Base inventory row's toggle. The controlled card
       reads /api/setup/models-status; the mock reports qwen 'ready' (consistent
       with the inventory row's "Installed" badge — a real backend derives both
       from the same disk state), so the ready card renders once expanded. The
       not-installed install-CTA rendering is covered by qwen-install.test.tsx. */
    const row = page.getByTestId('model-row-qwen-base');
    await row.getByTestId('model-install-toggle-qwen-base').click();
    await expect(page.getByTestId('qwen-install-ready')).toBeVisible();
    await expect(page.getByText(/Qwen3-TTS is installed/i)).toBeVisible();
  });
});

test.describe('Model Manager — Coqui install (per-row)', () => {
  test('opens the in-app Coqui XTTS v2 installer from its inventory row', async ({ page }) => {
    await page.goto('/#/models');
    await waitForRouteReady(page);

    /* fs-23 follow-up: expand the Coqui row's toggle. The controlled card reads
       /api/setup/models-status; the mock reports coqui 'ready' (consistent with
       the inventory row's "Installed" badge), so the ready card renders. The
       not-installed install-CTA rendering is covered by coqui-install.test.tsx. */
    const row = page.getByTestId('model-row-coqui');
    await row.getByTestId('model-install-toggle-coqui').click();
    await expect(page.getByTestId('coqui-install-ready')).toBeVisible();
    await expect(page.getByText(/Coqui XTTS v2 is installed/i)).toBeVisible();
  });
});
