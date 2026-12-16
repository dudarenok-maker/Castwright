import { test, expect, type Page } from '@playwright/test';
import { waitForListenViewReady } from './helpers';

/**
 * #5971 — a late click aimed at the export modal's Cancel must never land on
 * a control that does something else once the job has settled.
 *
 * Owner decision: Cancel and Submit get fixed positions, so what sits under
 * the cursor never changes role when a job finishes. Separate DOM nodes are
 * not enough: unmounting Cancel reflowed the right-aligned footer group, and
 * the primary's label going from "Exporting…" to a wider idle label grew it
 * leftward over Cancel's old box. This spec measures the layout itself:
 * record Cancel's box while the job runs, let the job settle, then sample
 * `document.elementFromPoint` across that box.
 *
 * Mock mode: the job ticks to `done` in ~2.4 s.
 */
const ENTRY_POINTS = [
  { name: 'generic download', open: openGeneric },
  { name: 'Voice tile', open: (p: Page) => openTile(p, 'voice') },
  { name: 'Audiobookshelf tile', open: (p: Page) => openTile(p, 'audiobookshelf') },
  { name: 'Smart AudioBook tile', open: (p: Page) => openTile(p, 'smart_audiobook') },
];
const VIEWPORTS = [
  { name: 'phone', width: 412, height: 915 },
  { name: 'desktop', width: 1280, height: 900 },
];

async function openGeneric(page: Page) {
  await page
    .getByTestId('download-tile-m4b')
    .getByRole('button', { name: /Download/i })
    .click();
}

async function openTile(page: Page, id: string) {
  await page.getByTestId(`listener-app-action-${id}`).click();
  await expect(page.getByTestId('export-audiobook-modal')).toBeVisible({ timeout: 10_000 });
  /* Blur autosaves the folder, which is what unlocks Submit. */
  const input = page.getByTestId('sync-folder-input');
  await input.fill('G:\\Audiobooks');
  await input.blur();
}

for (const vp of VIEWPORTS) {
  test.describe(`export modal footer positions — ${vp.name} ${vp.width}x${vp.height}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    for (const entry of ENTRY_POINTS) {
      test(`${entry.name}: nothing role-changing sits where Cancel was`, async ({ page }) => {
        await page.goto('/#/books/sb/listen');
        await waitForListenViewReady(page, /Solway Bay/i);
        await entry.open(page);
        await expect(page.getByTestId('export-audiobook-modal')).toBeVisible({ timeout: 10_000 });

        const submit = page.getByTestId('export-submit');
        await expect(submit).toBeEnabled({ timeout: 10_000 });
        await submit.click();

        const cancel = page.getByTestId('export-cancel');
        await expect(cancel).toBeVisible({ timeout: 10_000 });
        const box = await cancel.boundingBox();
        expect(box).not.toBeNull();

        await expect(page.getByTestId('export-active-job')).toContainText(/Done/, {
          timeout: 15_000,
        });

        const hits = await page.evaluate(({ x, y, width, height }) => {
          const out: string[] = [];
          const N = 8;
          for (let i = 0; i <= N; i++) {
            for (let j = 0; j <= N; j++) {
              const px = x + 1 + ((width - 2) * i) / N;
              const py = y + 1 + ((height - 2) * j) / N;
              const el = document.elementFromPoint(px, py);
              const bad = el?.closest(
                '[data-testid="export-submit"], [data-testid="export-retry"]',
              );
              const closeBtn = el?.closest('footer button');
              if (bad)
                out.push(`${bad.getAttribute('data-testid')} @${px.toFixed(0)},${py.toFixed(0)}`);
              else if (closeBtn && closeBtn.textContent?.trim() === 'Close')
                out.push(`Close @${px.toFixed(0)},${py.toFixed(0)}`);
            }
          }
          return out;
        }, box!);
        expect(hits, `controls found under Cancel's old box: ${hits.join(' | ')}`).toEqual([]);
      });
    }
  });
}
