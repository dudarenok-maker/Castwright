/* fs-21 wave 2 — C7: first-run setup wizard step-flow e2e.
 *
 * ?setup=notready drives the mock (mockGetSetupReadiness) to return
 * not-ready, which causes the boot gate to redirect to #/setup and
 * render the wizard in guided mode.
 *
 * Assertions are role/text based, not pixel/screenshot, so they stay
 * resilient across layout tweaks. Key wizard labels (from setup-wizard.tsx):
 *   - Back button:  "Back"  (disabled on step 1, enabled on step 2+)
 *   - Next button:  "Next"  (hidden on the last step — StepFinish owns
 *                            its own "Finish & open my library" button instead)
 *   - Progress:     "Step N of 8"
 *
 * Step order (steps.ts): environment, ffmpeg, analysis, voice, defaults,
 * library, lanCert, finish — 8 steps; Library is step 6.
 */

import { test, expect } from '@playwright/test';

test('first-run wizard renders with step UI when not ready', async ({ page }) => {
  await page.goto('/#/?setup=notready');
  await expect(page).toHaveURL(/#\/setup/);
  await expect(page.getByRole('heading', { name: /set up castwright/i })).toBeVisible();
  // Step 1 shows "Step 1 of 8" progress indicator
  await expect(page.getByText(/step 1 of 8/i)).toBeVisible();
  // Next is always enabled in guided mode
  await expect(page.getByRole('button', { name: /^next$/i })).toBeVisible();
  // Back is present but disabled on the first step
  await expect(page.getByRole('button', { name: /^back$/i })).toBeDisabled();
});

test('wizard can advance through steps (Next is always enabled)', async ({ page }) => {
  await page.goto('/#/?setup=notready');
  await expect(page.getByRole('heading', { name: /set up castwright/i })).toBeVisible();

  const next = page.getByRole('button', { name: /^next$/i });
  await next.click(); // step 1 → step 2

  // After advancing, Back becomes enabled
  await expect(page.getByRole('button', { name: /^back$/i })).toBeEnabled();
  // Progress indicator advances
  await expect(page.getByText(/step 2 of 8/i)).toBeVisible();
  // Next is still available (not on the last step yet)
  await expect(next).toBeVisible();
});

test('wizard reaches the Library step (step 6) and shows the resolved path', async ({ page }) => {
  await page.goto('/#/?setup=notready');
  await expect(page.getByRole('heading', { name: /set up castwright/i })).toBeVisible();

  const next = page.getByRole('button', { name: /^next$/i });
  // Advance 1 → 2 → 3 → 4 → 5 → 6 (Library) via Next ×5.
  for (let i = 0; i < 5; i++) {
    await expect(next).toBeVisible();
    await next.click();
  }
  await expect(page.getByText(/step 6 of 8/i)).toBeVisible();
  await expect(page.getByRole('heading', { name: /^library$/i })).toBeVisible();
  // The editable folder input is present (prefilled empty when no override).
  await expect(page.getByLabel(/library folder/i)).toBeVisible();
});

test('wizard reaches the last step and shows the finish button', async ({ page }) => {
  await page.goto('/#/?setup=notready');
  await expect(page.getByRole('heading', { name: /set up castwright/i })).toBeVisible();

  const next = page.getByRole('button', { name: /^next$/i });

  // Advance through steps 1 → … → 7 (Next disappears on step 8)
  for (let i = 0; i < 7; i++) {
    await expect(next).toBeVisible();
    await next.click();
  }

  // On step 8 the wizard's Next is gone; StepFinish owns the finish button
  await expect(page.getByText(/step 8 of 8/i)).toBeVisible();
  await expect(next).not.toBeVisible();
  await expect(page.getByRole('button', { name: /finish & open my library/i })).toBeVisible();
});

test('Tier-1 smoke test runs and renders audio (mock)', async ({ page }) => {
  await page.goto('/#/?setup=notready');
  await expect(page.getByRole('heading', { name: /set up castwright/i })).toBeVisible();

  // Advance through steps 1 → … → 8 (Finish) via Next ×7.
  // On step 8 the wizard's Next is gone; StepFinish owns the finish button.
  const next = page.getByRole('button', { name: /^next$/i });
  for (let i = 0; i < 7; i++) {
    await next.click();
  }
  await expect(page.getByText(/step 8 of 8/i)).toBeVisible();

  // On the Finish step: run the smoke test.
  const smoke = page.getByTestId('smoke-test-placeholder');
  await expect(smoke).toBeVisible();
  await smoke.click();

  // Mock api.runSmokeTest returns stub-a.mp3 → audio element appears.
  await expect(page.getByTestId('smoke-audio')).toBeVisible();

  // The finish button is also present.
  await expect(page.getByRole('button', { name: /finish & open my library/i })).toBeVisible();
});

test('boot gate stays out of the way when ready', async ({ page }) => {
  await page.goto('/#/');
  await expect(page).not.toHaveURL(/#\/setup/);
});

test('re-entry opens on the summary board and drills into the wizard', async ({ page }) => {
  // Default mock readiness is "complete" → #/setup renders the at-a-glance
  // summary (re-entry) rather than the linear wizard.
  await page.goto('/#/setup');
  await expect(page.getByRole('heading', { name: /set up castwright/i })).toBeVisible();
  await expect(page.getByTestId('setup-summary-board')).toBeVisible();
  // No wizard paging at the summary level.
  await expect(page.getByText(/step 1 of 8/i)).toHaveCount(0);

  // The Library summary row is present.
  await expect(page.getByTestId('setup-summary-row-library')).toBeVisible();

  // Clicking a summary row drills into that step of the guided flow.
  await page.getByTestId('setup-summary-row-ffmpeg').click();
  await expect(page.getByText(/step 2 of 8/i)).toBeVisible();

  // "Setup overview" returns to the summary board.
  await page.getByRole('button', { name: /setup overview/i }).click();
  await expect(page.getByTestId('setup-summary-board')).toBeVisible();
});

/* #6319 — the default mock readiness has the Whisper library missing. The card
   reads /api/whisper/detect with a raw fetch, so it is stubbed here. */
test('Voice step: the graphics card speech check offers the download and does not start it', async ({
  page,
}) => {
  let installs = 0;
  await page.route('**/api/whisper/detect', (r) =>
    r.fulfill({ json: { state: 'ready', installed: true, gpuLibrary: 'missing' } }),
  );
  await page.route('**/api/whisper/install', (r) => {
    installs += 1;
    return r.abort();
  });
  await page.goto('/#/setup');
  await page.getByTestId('setup-summary-row-speechCheck').click();
  await expect(page.getByText(/step 4 of 8/i)).toBeVisible();

  const item = page.getByTestId('speech-check-item');
  const gpu = item.getByRole('radio', { name: /on the graphics card/i });
  await gpu.click();
  await expect(gpu).toBeChecked();
  await expect(item.getByRole('button', { name: 'Download', exact: true })).toBeVisible();

  await page.getByRole('button', { name: /^next$/i }).click();
  await expect(page.getByText(/step 5 of 8/i)).toBeVisible();
  expect(installs).toBe(0);
});

test('Analysis step (step 3) exposes the Ollama pull list, Gemini card, and bridge line', async ({
  page,
}) => {
  await page.route('**/api/ollama/detect', (r) => r.fulfill({ json: { installed: true, version: '0.1.0' } }));
  await page.goto('/#/?setup=notready');
  const next = page.getByRole('button', { name: /^next$/i });
  await next.click(); // → ffmpeg (step 2)
  await next.click(); // → analysis (step 3)
  await expect(page.getByText(/step 3 of 8/i)).toBeVisible();
  await expect(page.getByText(/local via ollama/i)).toBeVisible();
  await expect(page.getByTestId('model-pull-status')).toBeVisible();
  await expect(page.getByText(/online via gemini/i)).toBeVisible();
  // In-app mock reports curated analyzer models already pulled → bridge line shows.
  await expect(page.getByTestId('analysis-local-bridge')).toBeVisible();
});
