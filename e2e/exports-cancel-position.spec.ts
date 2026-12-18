import { test, expect, type Page } from '@playwright/test';
import { waitForListenViewReady } from './helpers';

/**
 * #5971 — the export modal's footer keeps its controls in fixed places, so
 * what sits under the cursor never changes role when a job starts or settles.
 *
 * Owner decision: Cancel and Submit get fixed positions. Separate DOM nodes
 * are not enough, so this spec measures the layout itself. For each entry
 * point and viewport it:
 *  - start: records the idle Submit's box, clicks it, and samples
 *    `document.elementFromPoint` across that box once the job runs. It must
 *    never resolve to Cancel or Close (a second tap would abort the export);
 *  - settle: records Cancel's box while the job runs, lets the job settle,
 *    and samples across that box. It must never resolve to Submit, Retry or
 *    Close (a late click would start a new export);
 *  - fit: in idle, running and settled, the footer neither overflows nor
 *    clips (scrollWidth, the leftmost visible footer button inside the
 *    footer's content box, the primary inside the modal, no label wider than
 *    its button), the body does not pan sideways, every visible footer button
 *    is on screen (short phones must reach them), and while running and
 *    settled the job row is on screen too.
 * Coarse-pointer rows (`touch: true`) exercise the 44 px targets; 360 px
 * wide is the practical floor, below which the 44 px group cannot fit.
 *
 * Mock mode: the job ticks to `done` in ~2.4 s.
 */
const ENTRY_POINTS = [
  { name: 'generic download', open: openGeneric },
  { name: 'Voice tile', open: (p: Page) => openTile(p, 'voice') },
  { name: 'Audiobookshelf tile', open: (p: Page) => openTile(p, 'audiobookshelf') },
  { name: 'Smart AudioBook tile', open: (p: Page) => openTile(p, 'smart_audiobook') },
  { name: 'Captions tile', open: openCaptions },
];
const VIEWPORTS: Array<{ name: string; width: number; height: number; touch?: boolean }> = [
  { name: 'phone', width: 375, height: 812 },
  { name: 'phone', width: 412, height: 915 },
  { name: 'coarse Moto G4', width: 360, height: 640, touch: true },
  { name: 'coarse iPhone 13', width: 390, height: 664, touch: true },
  { name: 'desktop', width: 1280, height: 900 },
];

async function openGeneric(page: Page) {
  await page
    .getByTestId('download-tile-m4b')
    .getByRole('button', { name: /Download/i })
    .click();
}

async function openCaptions(page: Page) {
  await page
    .getByTestId('download-tile-captions')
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

type Box = { x: number; y: number; width: number; height: number };

/** Footer fits its box, the group stays inside it, nothing is clipped or off screen. */
async function expectFooterFits(page: Page, state: string) {
  const m = await page.evaluate(() => {
    const modal = document.querySelector('[data-testid="export-audiobook-modal"]')!;
    const footer = modal.querySelector('[data-testid="export-footer"]')!;
    const primary = (modal.querySelector('[data-testid="export-submit"]') ??
      modal.querySelector('[data-testid="export-retry"]'))!;
    const cancel = modal.querySelector('[data-testid="export-cancel"]')!;
    const scroller = modal.querySelector('.overflow-y-auto')!;
    const pad = parseFloat(getComputedStyle(footer).paddingLeft);
    const buttons = [...footer.querySelectorAll('button')].filter(
      (b) => getComputedStyle(b).visibility !== 'hidden',
    );
    return {
      scrollWidth: footer.scrollWidth,
      clientWidth: footer.clientWidth,
      primaryRight: primary.getBoundingClientRect().right,
      modalRight: modal.getBoundingClientRect().right,
      leftmostButton: Math.min(...buttons.map((b) => b.getBoundingClientRect().left)),
      labelOverflow: [primary, cancel].map((b) => b.scrollWidth - b.clientWidth),
      bodyScrollWidth: scroller.scrollWidth,
      bodyClientWidth: scroller.clientWidth,
      contentLeft: footer.getBoundingClientRect().left + pad,
      lowestBottom: Math.max(...buttons.map((b) => b.getBoundingClientRect().bottom)),
      innerHeight: window.innerHeight,
      innerWidth: window.innerWidth,
    };
  });
  expect(m.scrollWidth, `footer overflows when ${state}`).toBe(m.clientWidth);
  expect(m.primaryRight, `primary clipped by the modal when ${state}`).toBeLessThanOrEqual(
    m.modalRight,
  );
  expect(
    m.leftmostButton,
    `leftmost footer button spills left of the footer when ${state}`,
  ).toBeGreaterThanOrEqual(m.contentLeft - 0.5);
  /* CI (Linux, wider fonts) failed run 49786434461 on ~1px of slack that
     Windows hid; require a real margin below `sm` so font metrics can't flip it. */
  if (m.innerWidth < 640) {
    expect(
      m.leftmostButton - m.contentLeft,
      `footer buttons have under 8px of slack when ${state}`,
    ).toBeGreaterThanOrEqual(8);
  }
  expect(
    Math.max(...m.labelOverflow),
    `a label overflows its button when ${state}`,
  ).toBeLessThanOrEqual(0);
  expect(m.bodyScrollWidth, `the body pans sideways when ${state}`).toBe(m.bodyClientWidth);
  expect(m.lowestBottom, `a footer button is below the screen when ${state}`).toBeLessThanOrEqual(
    m.innerHeight,
  );
}

/**
 * The job row is really visible: inside the viewport, and its top and bottom
 * edges are not hidden by a scroll container or the footer (a bounding box
 * alone ignores overflow clipping, so probe with elementFromPoint).
 */
async function expectJobRowOnScreen(page: Page, state: string) {
  await expect(page.getByTestId('export-active-job')).toBeVisible();
  const r = await page.evaluate(() => {
    const row = document.querySelector('[data-testid="export-active-job"]')!;
    const b = row.getBoundingClientRect();
    const cx = b.left + b.width / 2;
    const hit = (y: number) =>
      !!document.elementFromPoint(cx, y)?.closest('[data-testid="export-active-job"]');
    return {
      top: b.top,
      bottom: b.bottom,
      innerHeight: window.innerHeight,
      topVisible: hit(b.top + 2),
      bottomVisible: hit(b.bottom - 2),
    };
  });
  expect(r.top, `job row starts above the screen when ${state}`).toBeGreaterThanOrEqual(0);
  expect(r.bottom, `job row is below the screen when ${state}`).toBeLessThanOrEqual(r.innerHeight);
  expect(r.topVisible && r.bottomVisible, `job row is clipped when ${state}`).toBe(true);
}

/** Role-changing controls under a box: the sampled hits, [] when none. */
async function hitsUnder(page: Page, box: Box, forbidden: string[]) {
  return page.evaluate(
    ({ b, ids }) => {
      const out: string[] = [];
      const N = 8;
      for (let i = 0; i <= N; i++) {
        for (let j = 0; j <= N; j++) {
          const px = b.x + 1 + ((b.width - 2) * i) / N;
          const py = b.y + 1 + ((b.height - 2) * j) / N;
          const el = document.elementFromPoint(px, py);
          for (const id of ids) {
            if (el?.closest(`[data-testid="${id}"]`))
              out.push(`${id} @${px.toFixed(0)},${py.toFixed(0)}`);
          }
          const closeBtn = el?.closest('footer button');
          if (closeBtn && closeBtn.textContent?.trim() === 'Close')
            out.push(`Close @${px.toFixed(0)},${py.toFixed(0)}`);
        }
      }
      return out;
    },
    { b: box, ids: forbidden },
  );
}

for (const vp of VIEWPORTS) {
  test.describe(`export modal footer positions — ${vp.name} ${vp.width}x${vp.height}`, () => {
    test.use({
      viewport: { width: vp.width, height: vp.height },
      ...(vp.touch ? { hasTouch: true, isMobile: true } : {}),
    });

    for (const entry of ENTRY_POINTS) {
      test(`${entry.name}: nothing role-changing sits where Cancel was`, async ({ page }) => {
        await page.goto('/#/books/sb/listen');
        await waitForListenViewReady(page, /Solway Bay/i);
        await entry.open(page);
        await expect(page.getByTestId('export-audiobook-modal')).toBeVisible({ timeout: 10_000 });

        const submit = page.getByTestId('export-submit');
        await expect(submit).toBeEnabled({ timeout: 10_000 });
        await expectFooterFits(page, 'idle');
        const idleBox = (await submit.boundingBox())!;
        await submit.click();

        const cancel = page.getByTestId('export-cancel');
        await expect(cancel).toBeVisible({ timeout: 10_000 });
        const box = await cancel.boundingBox();
        expect(box).not.toBeNull();
        /* Start transition: a second click on the idle Submit's box must not
           land on Cancel (which would abort the export just started) or Close. */
        const startHits = await hitsUnder(page, idleBox, ['export-cancel']);
        expect(startHits, `Cancel/Close under the idle Submit: ${startHits.join(' | ')}`).toEqual(
          [],
        );
        await expectFooterFits(page, 'running');
        await expectJobRowOnScreen(page, 'running');

        await expect(page.getByTestId('export-active-job')).toContainText(/Done/, {
          timeout: 15_000,
        });

        await expectFooterFits(page, 'settled');
        await expectJobRowOnScreen(page, 'settled');
        const hits = await hitsUnder(page, box!, ['export-submit', 'export-retry']);
        expect(hits, `controls found under Cancel's old box: ${hits.join(' | ')}`).toEqual([]);
      });
    }
  });
}
