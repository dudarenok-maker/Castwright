/* Plan 95 — analysing-stage multi-model UI + sticky status bar.
 *
 * Boots a fresh book through the upload flow, lands on /analysing, kicks
 * off the mock analysis stream, and asserts:
 *   1. Both phase-model chips are present in the DOM (Phase 0 + Phase 1).
 *   2. With no per-phase split configured (the default), both chips show the
 *      single effective model and Phase 1 shows NO "warms up after ch." hint
 *      (plan 118 — that handoff only happens when a split is engaged).
 *   3. Scrolling past the header pins the sticky bar at top-16 (header h1
 *      is no longer in viewport, sticky bar IS).
 *   4. Clicking the sticky bar's Pause button transitions activeStream.state
 *      to 'paused' in Redux + flips the button label to "Resume analysis".
 *   5. The Phase 0 swap dropdown renders read-only while a run is live
 *      (#3141 step 5 — it's a per-run pick for the NEXT run, not a
 *      settings write, so it has nothing to do mid-run).
 *
 *   6. #5156 — a card with no reported model reads "Starting…" while live and
 *      "Model not reported" once restored and not live; idle names the saved
 *      selection.
 *
 * The mock analysis stream (src/mocks/canned-data.ts) drives all four phases
 * in ~7.6 s before advancing the stage to confirm — assertions race that
 * window. Tests that need a longer hold pause the run first, or freeze
 * Playwright's clock (`bootAnalysingWithFrozenClock`).
 */

import { test, expect, type Page } from '@playwright/test';
import { bootFreshBookIntoAnalysing } from './helpers';

async function readAnalysisStream(page: Page) {
  return await page.evaluate(() => {
    const w = window as unknown as { __store__: { getState: () => unknown } };
    const state = w.__store__.getState() as {
      analysis: { activeStream: { state: string; phaseId: number } | null };
    };
    return state.analysis.activeStream;
  });
}

/* #4916 — both `phase-model-chip-0` copies (the PhaseCard's and the sticky
   analysis bar's) must name the SAME server-reported model, not merely
   exist. The sticky copy only mounts while phase 0 is the active phase
   (the mock sweeps all four phases in ~7.6 s), so poll for the moment
   both agree on the mock's server-reported label. */
async function expectChip0CopiesAgreeOnServerModel(page: Page) {
  await expect
    .poll(
      async () => {
        const texts = await page.getByTestId('phase-model-chip-0').allTextContents();
        return texts.length === 2 && texts[0].includes('Qwen3.5 9B (local)') && texts[0] === texts[1];
      },
      { timeout: 8_000 },
    )
    .toBe(true);
}

/* #5156 — boot with Playwright's clock installed, then freeze it on the idle
   analysing view. From here the mock stream (a `setInterval` that reads
   `Date.now()`) only advances inside `page.clock.runFor`, so a state that
   lasts 1.5 s in real time (phase 0 streaming) can be held and asserted. */
async function bootAnalysingWithFrozenClock(page: Page): Promise<void> {
  await page.clock.install();
  await bootFreshBookIntoAnalysing(page);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
}

/* Advance the frozen clock in small steps until `ready` holds. */
async function runClockUntil(page: Page, ready: () => Promise<boolean>): Promise<void> {
  await expect
    .poll(
      async () => {
        if (await ready()) return true;
        await page.clock.runFor(60);
        return false;
      },
      { timeout: 10_000, intervals: [50] },
    )
    .toBe(true);
}

async function readSnapshotModel(page: Page) {
  return await page.evaluate(() => {
    const w = window as unknown as { __store__: { getState: () => unknown } };
    const state = w.__store__.getState() as {
      analysis: { activeStream: { state: string; model?: string; modelPhaseId?: number } | null };
    };
    return state.analysis.activeStream;
  });
}

const chipText = async (page: Page, phaseId: 0 | 1) =>
  (await page.getByTestId(`phase-model-chip-${phaseId}`).allTextContents()).join(' | ');

/* Run this file's tests sequentially on a single worker. Each test does a cold
 * `bootFreshBookIntoAnalysing` (goto('/') + upload flow) that triggers a route-level
 * React.lazy chunk load; with fullyParallel + local workers these cold-loads pile
 * onto the single Vite dev server and the visibility timeouts flake under peak
 * battery contention (passes on retry in isolation, exhausts retries under full
 * load). Serial mode caps this file at one concurrent cold-load — the same
 * mitigation 10+ sibling specs use. */
test.describe.configure({ mode: 'serial' });

test.describe('plan 95 — analysing multi-model UI + sticky bar', () => {
  test('both phase-model chips are visible on the analysing view', async ({ page }) => {
    await bootFreshBookIntoAnalysing(page);
    await page.getByRole('button', { name: /Start analysis/i }).click();
    /* Two phase-0 chips render once the SSE starts: one inside the
       PhaseCard, one inside the sticky bar. Both are intentional —
       assert via count + visibility, not single-match getByTestId. */
    await expect(page.getByTestId('phase-model-chip-0').first()).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId('phase-model-chip-0')).toHaveCount(2);
    /* #4916 — both copies must also read the SAME server-reported text. */
    await expectChip0CopiesAgreeOnServerModel(page);
    /* Phase 1 chip only renders inside the PhaseCard (the sticky bar
       only mounts the chip for the ACTIVE phase). One occurrence. */
    await expect(page.getByTestId('phase-model-chip-1')).toBeVisible();
    await expect(page.getByTestId('phase-model-chip-1')).toHaveCount(1);
    /* Phase 2 has no chip — no model selection for the library-match phase. */
    await expect(page.getByTestId('phase-model-chip-2')).toHaveCount(0);
  });

  test('single-model (no split): both chips name the server-reported model and Phase 1 shows no warm-up hint', async ({
    page,
  }) => {
    await bootFreshBookIntoAnalysing(page);
    await page.getByRole('button', { name: /Start analysis/i }).click();
    const phase1 = page.getByTestId('phase-model-chip-1');
    await expect(phase1).toBeVisible({ timeout: 5_000 });
    /* The mock analysis stream emits `model: 'qwen3.5:9b'` on every phase
       event (Task 2 — the mock exercises the "server ran a different model
       than the UI default" path). With Task 2 wired, the chip now prefers
       the server-reported id over the Redux selection (Gemini 3.1 Flash Lite),
       so both chips must show the 9B label once the SSE arrives. */
    await expectChip0CopiesAgreeOnServerModel(page);
    await expect(phase1.first()).toContainText('Qwen3.5 9B (local)');
    /* And no false promise of a handoff that won't happen with the split off. */
    /* The sticky bar may have moved on to phase 1 by now, giving two
       chip-1 copies, so assert that NONE of them carries the hint. */
    await expect(phase1.filter({ hasText: /warms up/i })).toHaveCount(0);
  });

  test('sticky bar remains in viewport after the page scrolls', async ({ page }) => {
    /* Short viewport so the analysing view's content reliably overflows.
       Mock book pages are tight (~3 phase rows on a 2-chapter manuscript);
       at default 720px the content frequently fits above the fold. */
    await page.setViewportSize({ width: 1280, height: 400 });
    await bootFreshBookIntoAnalysing(page);
    await page.getByRole('button', { name: /Start analysis/i }).click();
    await expect(page.getByTestId('sticky-analysis-bar')).toBeVisible({ timeout: 5_000 });

    /* Capture the natural top before scroll. */
    const before = await page
      .getByTestId('sticky-analysis-bar')
      .evaluate((el) => Math.round(el.getBoundingClientRect().top));

    /* Scroll enough to push everything that's NOT sticky past the top. */
    await page.evaluate(() => window.scrollBy(0, 300));

    /* The defining test for `position: sticky`: after scrolling 300 px, a
       NON-sticky element at `before` would move to `before - 300` (off
       viewport when before<300). The sticky bar must stay >=0 and still be
       in viewport. */
    const after = await page
      .getByTestId('sticky-analysis-bar')
      .evaluate((el) => Math.round(el.getBoundingClientRect().top));
    expect(after).toBeGreaterThanOrEqual(0);
    /* And the sticky.top:64 clamp: the bar shouldn't keep moving down past
       the topbar even though we scrolled. `after` should be near `before`
       or higher (i.e. closer to top), not 300 px lower than where it started. */
    expect(after).toBeLessThanOrEqual(before + 5);
    await expect(page.getByTestId('sticky-analysis-bar')).toBeInViewport();
  });

  test('clicking Pause inside the sticky bar pauses the analysis', async ({ page }) => {
    await bootFreshBookIntoAnalysing(page);
    await page.getByRole('button', { name: /Start analysis/i }).click();
    await expect(page.getByTestId('sticky-pause-button')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId('sticky-pause-button')).toHaveText(/Pause analysis/);

    await page.getByTestId('sticky-pause-button').click();

    /* The slice flips to paused. */
    await expect
      .poll(async () => (await readAnalysisStream(page))?.state, { timeout: 5_000 })
      .toBe('paused');

    /* The sticky bar unmounts once isAnalysisRunning is false (see plan 95
       mutual-exclusivity invariant in src/views/analysing.tsx). The inline
       Resume button takes over. */
    await expect(page.getByTestId('sticky-pause-button')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Resume analysis/i })).toBeVisible();
  });

  test('chip shows the server-reported model label, not the Redux default', async ({ page }) => {
    /* The mock analysis stream (mockAnalyseManuscript in src/lib/api.ts)
       emits `model: 'qwen3.5:9b'` on every phase event.  The Redux default
       for a fresh account is Gemini 3.1 Flash Lite.  Task 2 wires the chip
       to prefer the server-reported model id over the Redux selection, so
       once the first phase event arrives the chip must flip to the 9B label
       rather than the UI's default. */
    await bootFreshBookIntoAnalysing(page);
    await page.getByRole('button', { name: /Start analysis/i }).click();
    const chip0 = page.getByTestId('phase-model-chip-0').first();
    await expect(chip0).toBeVisible({ timeout: 5_000 });
    /* Server emitted qwen3.5:9b — chip must reflect that, not the Redux default. */
    await expect(chip0).toContainText('Qwen3.5 9B (local)');
    await expect(chip0).not.toContainText('Gemini');
  });

  test('Phase 0 model swap is read-only while a run is live (#3141 step 5 — per-run pick, not a settings write)', async ({
    page,
  }) => {
    /* #3141 step 5 superseded this control's old behavior (dispatching
       saveAccountSettings + a toast while the run kept streaming): the
       swap now only ever applies to the NEXT run started from this view,
       so it renders disabled — still showing the current pick — for the
       duration of any live run. See analyzer-settings-ownership.spec.ts's
       "a per-run phase pick does not change settings" for the idle-view
       per-run-pick path this control actually drives. */
    await bootFreshBookIntoAnalysing(page);
    await page.getByRole('button', { name: /Start analysis/i }).click();
    const swap0 = page.getByTestId('phase-model-swap-0');
    await expect(swap0).toBeVisible({ timeout: 5_000 });

    await expect(swap0).toBeDisabled();
    await expect(swap0).toHaveAttribute(
      'title',
      'A run is in progress — pick a model for the next run started from this view.',
    );
  });

  test('live run: a card with no reported model reads "Starting…" until the server names it (#5156)', async ({
    page,
  }) => {
    await bootAnalysingWithFrozenClock(page);
    await page.getByRole('button', { name: /Start analysis/i }).click();
    /* Phase 0 has reported (so the stream is live and ticking); phase 1 has not. */
    await runClockUntil(page, async () => (await chipText(page, 0)).includes('Qwen3.5 9B (local)'));
    const chip1 = page.getByTestId('phase-model-chip-1');
    await expect(chip1).toHaveCount(1);
    await expect(chip1).toContainText('Starting…');
    await expect(chip1).not.toContainText('Qwen3.5 4B (local)');

    await runClockUntil(page, async () => (await chipText(page, 1)).includes('Qwen3.5 9B (local)'));
    await expect(chip1.first()).toContainText('Qwen3.5 9B (local)');
    await expect(chip1.filter({ hasText: 'Starting…' })).toHaveCount(0);
  });

  test('restored and not live: only the snapshot\'s phase card names the model, the other reads "Model not reported" (#5156)', async ({
    page,
  }) => {
    await bootAnalysingWithFrozenClock(page);
    await page.getByRole('button', { name: /Start analysis/i }).click();
    await runClockUntil(page, async () => (await chipText(page, 0)).includes('Qwen3.5 9B (local)'));
    await page.getByTestId('sticky-pause-button').click();
    await expect.poll(async () => (await readAnalysisStream(page))?.state).toBe('paused');

    /* In-app navigation keeps the Redux snapshot and remounts the view, so the
       view's own reported models are gone. A reload would not do: the mock's
       `getAnalysisState` returns null. */
    const analysingHash = await page.evaluate(() => location.hash);
    const resumeButton = page.getByRole('button', { name: /Resume analysis/i });
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await runClockUntil(page, async () => (await resumeButton.count()) === 0);
    await expect(page.getByTestId('phase-model-chip-0')).toHaveCount(0);
    await page.evaluate((hash) => {
      location.hash = hash;
    }, analysingHash);
    await runClockUntil(page, async () => (await resumeButton.count()) === 1);

    /* The mock ignores the abort signal, so clock time spent navigating may
       have moved the snapshot on. Follow the store, not a fixed phase. */
    const snapshot = await readSnapshotModel(page);
    expect(snapshot?.state).toBe('paused');
    expect([0, 1]).toContain(snapshot?.modelPhaseId);
    const seeded = snapshot?.modelPhaseId as 0 | 1;
    const other = seeded === 0 ? 1 : 0;
    await expect(page.getByTestId(`phase-model-chip-${seeded}`)).toContainText('Qwen3.5 9B (local)');
    await expect(page.getByTestId(`phase-model-chip-${other}`)).toContainText('Model not reported');
  });

  test('idle: before Start the chip names the saved selection, not "Starting…" (#5156)', async ({
    page,
  }) => {
    await bootFreshBookIntoAnalysing(page);
    const chip0 = page.getByTestId('phase-model-chip-0');
    await expect(chip0).toHaveCount(1);
    /* The mock account's saved default, which differs from the 9B model the mock
       server reports once a run is live. */
    await expect(chip0).toContainText('Qwen3.5 4B (local)');
    await expect(chip0).not.toContainText('Qwen3.5 9B (local)');
    await expect(chip0).not.toContainText('Starting…');
    await expect(chip0).not.toContainText('Model not reported');
  });

  test('live ticker shows "section M/N" sub-bar when mock emits sectionsDone/sectionsTotal', async ({
    page,
  }) => {
    /* The mock analysis stream (mockAnalyseManuscript in src/lib/api.ts)
       emits a live payload on Phase 0 that steps sectionsDone 0 -> 1 -> 2 with
       sectionsTotal:5. Assert the section text renders in the ticker before
       the phase completes. */
    await bootAnalysingWithFrozenClock(page);
    await page.getByRole('button', { name: /Start analysis/i }).click();
    /* The mock shows "section 2/5" (sectionsDone 1; the card counts the section in flight) only for
       progress 0.5-0.6 of phase 0 (150 ms of a 1.5 s phase), then replaces it; on a frozen clock it is
       held until the next runFor, so it can be asserted without a race (#5165). */
    const sectionText = page.getByText(/section 2\/5/i);
    await runClockUntil(page, async () => (await sectionText.count()) > 0);
    await expect(sectionText).toBeVisible();
  });
});
