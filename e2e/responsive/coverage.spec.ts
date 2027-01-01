/* Plan 81 wave 5 — full per-view responsive coverage.
 *
 * Runs every view × every Playwright project (chromium / mobile-chrome /
 * tablet-chrome) per the testMatch glob in playwright.config.ts. Each
 * view's spec:
 *   1. Navigates to the view's URL with the Solway Bay fixture book ('sb').
 *   2. Waits for a hydration signal (a heading or button known to mount once
 *      the view's redux slices are populated).
 *   3. Asserts `documentElement.scrollWidth <= clientWidth + 1` so there's
 *      no horizontal overflow at the project's viewport size.
 *
 * Waves 1-4 brought every primary surface up to mobile + tablet width:
 *   - Wave 2 (chrome): top-bar + mini-player + modal infra.
 *   - Wave 3 (parallel agents): books, confirm-cast, manuscript, listen,
 *     generation, upload, cast — each view file scoped responsive.
 *   - Wave 4: tap-to-assign + pointer-event boundaries (touch
 *     affordances).
 *
 * Wave 5 is the regression gate: any future PR that lands a layout
 * change without a matching responsive update will trip the no-overflow
 * assertion at one of the three viewport sizes.
 *
 * Why this is separate from `e2e/responsive/baseline.spec.ts`:
 *   baseline.spec.ts is the minimal smoke that wave-1 shipped before
 *   any responsive layout work landed. It only asserts library + listen
 *   render. coverage.spec.ts is the strict matrix that ships once all
 *   views are responsive. Keeping them separate makes the test history
 *   tell the story: baseline was the contract from wave 1 → wave 4,
 *   coverage is the contract from wave 5 onwards.
 */

import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { goToAnalysing } from '../helpers';

async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => {
    const el = document.documentElement;
    return el.scrollWidth - el.clientWidth;
  });
  expect(overflow, 'horizontal page overflow').toBeLessThanOrEqual(1);
}

test.describe('responsive coverage (all views × all viewports)', () => {
  test('books library', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('button', { name: /Start a new book/i }).first()).toBeVisible({
      timeout: 10_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('damaged book: its restore button and snapshot list fit the screen (#7012)', async ({
    page,
  }) => {
    await page.goto('/');
    const button = page.getByRole('button', { name: 'Restore a snapshot' });
    await expect(button).toBeVisible({ timeout: 10_000 });
    const touch = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
    const height = async (of: typeof button) => (await of.boundingBox())!.height;
    if (touch) expect(await height(button)).toBeGreaterThanOrEqual(44);
    await expectNoHorizontalScroll(page);
    await button.click();
    const row = page.getByRole('dialog').getByRole('listitem').first().getByRole('button');
    await expect(row).toBeInViewport();
    if (touch) expect(await height(row)).toBeGreaterThanOrEqual(44);
    await expectNoHorizontalScroll(page);
  });

  test('upload view', async ({ page }) => {
    await page.goto('/#/new');
    /* 10 s budget rather than 5 s — the upload view's mount runs through
       re-upload-mode detection, library lookup, and the local-analyzer
       guard before the Paste-text button mounts. Under tablet-chrome
       parallel contention the 5 s budget was undersized. */
    await expect(page.getByRole('button', { name: /Paste text/i })).toBeVisible({
      timeout: 10_000,
    });
    await page.waitForTimeout(200);
    await expectNoHorizontalScroll(page);
  });

  test('details view with a cover', async ({ page }) => {
    await page.goto('/#/new');
    await page.getByRole('button', { name: /Paste text/i }).click();
    await page.locator('textarea').fill('# The Cover Test Book\n\n# Chapter 1\n\nA paragraph.\n');
    await page.getByRole('button', { name: /Upload pasted text/i }).click();
    const cover = page.getByTestId('confirm-cover-image');
    await expect(cover).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(() => cover.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0);
    await expectNoHorizontalScroll(page);
  });

  test('analysing view (pre-start)', async ({ page }) => {
    /* #4203 — the phase card's model row used to run past the card edge and,
       on the Linux runner's wider font metrics, past the viewport. Reached via
       the real new-book flow so the page arrives scrolled, as on a phone. */
    await goToAnalysing(page);
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
    /* The page-level check alone is font-metric dependent (Windows fits by
       ~7 px, the Linux runner does not), so also pin the cause: the model
       dropdowns must stay inside their phase-card row. */
    const spill = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="phase-model-swap-"]')).map(
        (sel) => {
          const row = sel.closest<HTMLElement>('div.px-6.py-4');
          /* A row that is not found must fail the check, not read as "no spill". */
          return row
            ? sel.getBoundingClientRect().right - row.getBoundingClientRect().right
            : Infinity;
        },
      ),
    );
    expect(spill.length, 'phase model dropdowns rendered').toBeGreaterThan(0);
    for (const px of spill) expect(px, 'dropdown spills past its phase card').toBeLessThanOrEqual(1);
  });

  test('listen view — Solway Bay fixture', async ({ page }) => {
    await page.goto('/#/books/sb/listen');
    await expect(page.getByRole('heading', { name: /Solway Bay/i, level: 1 })).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByRole('button', { name: /Play from the start/i })).toBeEnabled({
      timeout: 5_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('manuscript view — Solway Bay fixture', async ({ page }) => {
    await page.goto('/#/books/sb/manuscript?chapter=3');
    /* Per-chapter h1 ("Chapter N — Title") is the hydration signal that
       works at ALL viewports — it mounts when the chapters slice has
       loaded the current chapter. The original h2 "Chapters" lives
       inside the SidebarPanels which on `<lg:` only renders inside a
       closed <Drawer>, so it's not in the DOM at mobile/tablet width. */
    await expect(page.getByRole('heading', { name: /^Chapter \d+/i, level: 1 })).toBeVisible({
      timeout: 10_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('cast view — Solway Bay fixture', async ({ page }) => {
    await page.goto('/#/books/sb/cast');
    /* The cast view's primary heading is "Voices generated from <title>"
       per src/views/cast.tsx MixedHeading. The Library pill is reliably
       visible at the top under sm: where the desktop aside is hidden. */
    await expect(page.getByText(/Voices generated from/i)).toBeVisible({
      timeout: 5_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('generation view — Solway Bay fixture', async ({ page }) => {
    await page.goto('/#/books/sb/generate');
    /* CH 01 renders once the chapters slice has hydrated — same signal used
       in e2e/responsive/visual.spec.ts for the generation screenshot. */
    await expect(page.getByText(/^CH 01$/)).toBeVisible({ timeout: 10_000 });
    await expectNoHorizontalScroll(page);
  });

  test('voices (global) view', async ({ page }) => {
    await page.goto('/#/voices');
    /* h1 "Every voice you've ever generated" mounts once the voices slice loads. */
    await expect(page.getByRole('heading', { name: /Every voice you've ever generated/i })).toBeVisible({ timeout: 10_000 });
    /* fs-38 Wave 1 — the three-segment section nav (My voices | In use |
       Catalogue, src/views/voices.tsx). Runs at all three projects
       (chromium / mobile-chrome / tablet-chrome) via this file's testMatch
       glob, so this one assertion covers all three viewports. */
    await expect(page.getByRole('group', { name: 'Voice library sections' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'My voices', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'In use', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Catalogue', exact: true })).toBeVisible();
    await expectNoHorizontalScroll(page);
  });

  test('changelog (global) view', async ({ page }) => {
    /* Route is #/log (router grammar), not #/changelog — the latter silently
       falls back to the books library, which the old bare waitForTimeout masked. */
    await page.goto('/#/log');
    /* h1 "Everything that's happened" mounts once the changelog view renders. */
    await expect(page.getByRole('heading', { name: /Everything that's happened/i })).toBeVisible({ timeout: 10_000 });
    await expectNoHorizontalScroll(page);
  });

  test('admin (global) view', async ({ page }) => {
    await page.goto('/#/admin');
    await expect(page.getByRole('heading', { name: 'Admin', level: 2 })).toBeVisible({
      timeout: 5_000,
    });
    /* Health board hydrates from the mocked GET /api/diagnostics. */
    await expect(page.getByTestId('health-board')).toBeVisible({ timeout: 5_000 });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('model-manager (global) view', async ({ page }) => {
    await page.goto('/#/models');
    /* Inventory hydrates from the mocked GET /api/models/inventory. */
    await expect(page.getByTestId('model-inventory')).toBeVisible({ timeout: 5_000 });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('about (global) view', async ({ page }) => {
    await page.goto('/#/about');
    /* "What it is" is a stable h2 in the rebuilt 7-block page (fe-37). */
    await expect(page.getByRole('heading', { name: /What it is/i })).toBeVisible({
      timeout: 5_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('help (global) view', async ({ page }) => {
    await page.goto('/#/help');
    await expect(page.getByRole('heading', { name: 'Troubleshooting' })).toBeVisible({
      timeout: 5_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('release-notes (global) view', async ({ page }) => {
    await page.goto('/#/release-notes');
    /* The mock /api/info serves the real bundled RELEASE_NOTES.md; any
       rendered per-version section heading ("Castwright X.Y.Z…") is the
       hydration signal that useAppInfo resolved and the history rendered —
       version-agnostic so a release cut can't break this spec. */
    await expect(
      page.getByRole('heading', { name: /Castwright \d+\.\d+\.\d+/ }).first(),
    ).toBeVisible({ timeout: 5_000 });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('queue modal (plan 102)', async ({ page }) => {
    /* Intercept /api/queue so the layout's mount-effect loadQueue
       resolves and the modal can render — mock-mode otherwise has no
       server-side queue endpoint and the slice stays in unloaded
       state, which would render an empty modal with no horizontal-
       overflow risk to assert against. */
    await page.route('**/api/queue', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          entries: [
            {
              id: 'demo-1',
              bookId: 'sb',
              chapterId: 1,
              scope: 'this',
              addedAt: new Date().toISOString(),
              status: 'queued',
              order: 0,
            },
            {
              id: 'demo-2',
              bookId: 'sb',
              chapterId: 2,
              scope: 'this',
              addedAt: new Date().toISOString(),
              status: 'queued',
              order: 1,
            },
          ],
          paused: false,
        }),
      }),
    );
    await page.goto('/#/books/sb/generate');
    /* The View queue button mounts inside Generate header; data-testid
       is the stable hook. */
    const viewQueue = page.getByTestId('generation-view-queue');
    await viewQueue.waitFor({ state: 'visible', timeout: 10_000 });
    await viewQueue.click();
    /* Modal renders with aria-label="Generation queue" on every
       viewport (dialog on >= sm, full-screen sheet on phone). */
    await page.getByRole('dialog', { name: /Generation queue/i }).waitFor({
      state: 'visible',
      timeout: 5_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('setup view (boot gate not-ready)', async ({ page }) => {
    await page.goto('/#/?setup=notready');
    await expect(page.getByRole('heading', { name: /Set up Castwright/i })).toBeVisible({
      timeout: 5_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('advanced configuration view', async ({ page }) => {
    await page.goto('/#/advanced');
    await expect(page.getByRole('heading', { name: /Advanced configuration/i })).toBeVisible({ timeout: 5_000 });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('status popover', async ({ page }) => {
    /* The Status pill is always present in a book context; clicking it pins
       the popover open (TTS controls + analysis/generation/revisions). The
       portaled, width-clamped panel must not introduce horizontal overflow. */
    await page.goto('/#/books/sb/generate');
    const statusPill = page.getByTestId('status-pill');
    await statusPill.waitFor({ state: 'visible', timeout: 10_000 });
    await statusPill.click();
    await page.getByTestId('status-popover').waitFor({
      state: 'visible',
      timeout: 5_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('stats (global) view', async ({ page }) => {
    /* Seed a minimal payload so the view renders real content (lede, sparkbars)
       rather than the loading skeleton — the mock returns __SEED_LIBRARY_STATS__
       when set before boot, identical to the listen-resume seeding pattern. */
    await page.addInitScript(() => {
      (window as unknown as { __SEED_LIBRARY_STATS__: unknown }).__SEED_LIBRARY_STATS__ = {
        totalListenedSec: 3600,
        booksFinished: 1,
        perBook: [
          { bookId: 'sb', title: 'Solway Bay', completionPct: 1, finished: true },
        ],
        perSeries: [],
        byDay: [
          { date: '2026-06-13', seconds: 3600 },
        ],
      };
    });
    await page.goto('/#/stats');
    /* Lede resolves once the async getLibraryStats() fetch completes.
       Cold Vite transform on the first run of this spec can push past
       10 s — use the same 15 s budget other data-dependent views use. */
    await expect(page.getByTestId('stats-lede')).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('guided-tour overlay (tour bubble visible across viewports)', async ({ page }) => {
    /* Start the linear tour via the ? menu. loadSample resolves in ~150 ms
       (mock); the bubble portals to document.body so it is never clipped by
       the top-bar's overflow-x-clip. Asserting the bubble is visible (not
       overflowed off-screen) is sufficient — horizontal-scroll is the main
       risk at narrow viewports. */
    await page.goto('/#/');
    if ((page.viewportSize()?.width ?? 0) < 640) {
      /* Below sm the inline ? menu is hidden (#4567); the drawer carries Help. */
      await page.getByTestId('topbar-nav-toggle').click();
      await page.getByTestId('nav-drawer-link-tour').click();
    } else {
      await page.getByTestId('topbar-help').click();
      await page.getByRole('menuitem', { name: /take the tour/i }).click();
    }
    await page.getByTestId('tour-bubble').waitFor({ state: 'visible', timeout: 12_000 });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('series-memory chip visible and tappable in library (fe-40)', async ({ page }) => {
    /* The "Northern Coast Trilogy" series in the mock library carries a
       seriesMemory summary, which renders the series-memory chip. Assert
       it is visible (no overflow clips it) and that clicking it opens the
       reveal dialog without causing horizontal scroll — the chip's
       min-h-[44px] touch target is the main risk at phone width. */
    await page.goto('/');
    await expect(page.getByRole('button', { name: /Start a new book/i }).first()).toBeVisible({
      timeout: 10_000,
    });
    const chip = page.getByTestId('series-memory-chip').first();
    await expect(chip).toBeVisible({ timeout: 10_000 });
    await chip.click();
    await page.getByRole('dialog').waitFor({ state: 'visible', timeout: 5_000 });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });

  test('script-review modal (fs-58)', async ({ page }) => {
    /* Navigate to Solway Bay manuscript. The "Review Script" button is in the
       chapter header area. Click it and assert the modal renders without
       horizontal overflow at every viewport. */
    await page.goto('/#/books/sb/manuscript?chapter=3');
    await expect(page.getByRole('heading', { name: /^Chapter \d+/i, level: 1 })).toBeVisible({
      timeout: 10_000,
    });
    const reviewBtn = page.getByTestId('review-script-chapter');
    await expect(reviewBtn).toBeVisible({ timeout: 5_000 });
    await reviewBtn.click();
    /* Wait for the ScriptReviewDiff modal (mock resolves in ~60 ms). */
    await expect(page.getByRole('heading', { name: /Script review suggestions/i })).toBeVisible({
      timeout: 10_000,
    });
    await page.waitForTimeout(300);
    await expectNoHorizontalScroll(page);
  });
});
