import { test, expect, type Locator, type Page } from '@playwright/test';
import { waitForListenViewReady } from './helpers';

/**
 * #6016 — the export queue row stays usable on a phone.
 *
 * Below `sm` (640 px) the row stacks status, error reason and actions under
 * the title instead of clipping them inside the export modal's card. This spec
 * proves it in a real browser, in both places the shared row renders:
 *  - the export modal's active-job row (a done row, then the same job turned
 *    failed with an error reason);
 *  - the Listen view's export queue rail.
 *
 * At 412 px and coarse-pointer 360 px every part of the row is visible and
 * inside its container, the row does not overflow sideways, and (360 coarse)
 * each action button is a 44x44 touch target. At 1280 px the row is still one
 * line. Viewports follow e2e/exports-cancel-position.spec.ts.
 *
 * A failed job: mock mode has no path that fails an export, so once the mock
 * job is done (terminal, so the poller no longer touches it) the spec turns
 * that job into a failed one through `window.__store__`, the same job record
 * the server would report. No mock change is needed.
 */
const PHONES: Array<{ name: string; width: number; height: number; touch?: boolean }> = [
  { name: 'phone', width: 412, height: 915 },
  { name: 'coarse Moto G4', width: 360, height: 640, touch: true },
];
const FAIL_REASON = 'The export ran out of disk space.';
/* Sub-pixel slack, as the precedent allows (CI fonts are wider than Windows'). */
const SLACK = 1;

type Box = { x: number; y: number; width: number; height: number };

async function openGenericModal(page: Page) {
  await page.goto('/#/books/sb/listen');
  await waitForListenViewReady(page, /Solway Bay/i);
  await page
    .getByTestId('download-tile-m4b')
    .getByRole('button', { name: /Download/i })
    .click();
  await expect(page.getByTestId('export-audiobook-modal')).toBeVisible({ timeout: 10_000 });
}

/** Run the mock export to `done` and return the modal's active-job row. */
async function runExportToDone(page: Page) {
  await page.getByTestId('export-submit').click();
  const job = page.getByTestId('export-active-job');
  await expect(job).toContainText(/Done/, { timeout: 15_000 });
  return job;
}

/** Turn the (terminal) done job in the store into a failed one with a reason. */
async function failTheJob(page: Page, reason: string) {
  await page.evaluate((errorReason) => {
    type Job = Record<string, unknown> & { bookId: string };
    const w = window as unknown as {
      __store__: {
        getState: () => { exports: { byBookId: Record<string, Job[]> } };
        dispatch: (a: unknown) => void;
      };
    };
    const [job] = Object.values(w.__store__.getState().exports.byBookId).flat();
    w.__store__.dispatch({
      type: 'exports/exportUpdated',
      payload: { ...job, status: 'failed', errorReason, downloadUrl: null, completedAt: null },
    });
  }, reason);
}

async function box(el: Locator, what: string): Promise<Box> {
  const b = await el.boundingBox();
  expect(b, `${what} has no box (not rendered)`).not.toBeNull();
  return b!;
}

function expectInside(inner: Box, outer: Box, what: string, where: string) {
  const msg = (side: string) => `${what} sticks out of ${where} on the ${side}`;
  expect(inner.x, msg('left')).toBeGreaterThanOrEqual(outer.x - SLACK);
  expect(inner.x + inner.width, msg('right')).toBeLessThanOrEqual(outer.x + outer.width + SLACK);
  expect(inner.y, msg('top')).toBeGreaterThanOrEqual(outer.y - SLACK);
  expect(inner.y + inner.height, msg('bottom')).toBeLessThanOrEqual(outer.y + outer.height + SLACK);
}

async function expectNoSidewaysOverflow(row: Locator, what: string) {
  const m = await row.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(
    m.sw,
    `${what} overflows sideways (scrollWidth ${m.sw} > clientWidth ${m.cw})`,
  ).toBeLessThanOrEqual(m.cw + SLACK);
}

/** Status, optional reason and every action button: visible, inside `container`. */
async function expectRowParts(
  row: Locator,
  container: Box,
  where: string,
  vp: string,
  opts: { status: string; reason?: string; minTarget?: number },
) {
  const status = row.getByText(opts.status, { exact: true });
  await expect(status, `${opts.status} status text is hidden at ${vp} in ${where}`).toBeVisible();
  expectInside(
    await box(status, `${opts.status} status`),
    container,
    `${opts.status} status at ${vp}`,
    where,
  );

  if (opts.reason) {
    const reason = row.getByText(opts.reason);
    await expect(reason, `error reason is hidden at ${vp} in ${where}`).toBeVisible();
    expectInside(await box(reason, 'error reason'), container, `error reason at ${vp}`, where);
  }

  const buttons = row.locator('button');
  const count = await buttons.count();
  expect(count, `${opts.status} row has no action buttons at ${vp} in ${where}`).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const btn = buttons.nth(i);
    const label = (await btn.getAttribute('title')) ?? `button ${i}`;
    await expect(btn, `action "${label}" is hidden at ${vp} in ${where}`).toBeVisible();
    const b = await box(btn, `action "${label}"`);
    expectInside(b, container, `action "${label}" at ${vp}`, where);
    if (opts.minTarget) {
      expect(
        b.width,
        `action "${label}" is narrower than ${opts.minTarget}px at ${vp}`,
      ).toBeGreaterThanOrEqual(opts.minTarget - SLACK);
      expect(
        b.height,
        `action "${label}" is shorter than ${opts.minTarget}px at ${vp}`,
      ).toBeGreaterThanOrEqual(opts.minTarget - SLACK);
    }
  }
}

for (const vp of PHONES) {
  const label = `${vp.name} ${vp.width}x${vp.height}`;
  test.describe(`export queue row on a phone — ${label}`, () => {
    test.use({
      viewport: { width: vp.width, height: vp.height },
      ...(vp.touch ? { hasTouch: true, isMobile: true } : {}),
    });
    const minTarget = vp.touch ? 44 : undefined;

    test('modal: a done row and a failed row show status, reason and actions inside the card', async ({
      page,
    }) => {
      await openGenericModal(page);
      const modal = page.getByTestId('export-audiobook-modal');
      const job = await runExportToDone(page);
      const rowRoot = job.locator('> div');

      await expectRowParts(rowRoot, await box(modal, 'modal'), 'the export modal', label, {
        status: 'Done',
        minTarget,
      });
      await expectNoSidewaysOverflow(rowRoot, `done row at ${label}`);

      await failTheJob(page, FAIL_REASON);
      await expect(job).toContainText(/Failed/);
      await expectRowParts(rowRoot, await box(modal, 'modal'), 'the export modal', label, {
        status: 'Failed',
        reason: FAIL_REASON,
        minTarget,
      });
      await expectNoSidewaysOverflow(rowRoot, `failed row at ${label}`);
    });

    test('listen rail: the row does not overflow and its status is visible in the section', async ({
      page,
    }) => {
      await openGenericModal(page);
      await runExportToDone(page);
      await failTheJob(page, FAIL_REASON);
      await page
        .getByTestId('export-audiobook-modal')
        .locator('footer')
        .getByRole('button', { name: 'Close', exact: true })
        .click();
      await expect(page.getByTestId('export-audiobook-modal')).toBeHidden();

      const rail = page.getByTestId('export-queue-rail');
      await rail.scrollIntoViewIfNeeded();
      const railBox = await box(rail, 'export queue rail');
      const rows = rail.locator('div.divide-y > div');
      expect(await rows.count(), `no export history rows in the rail at ${label}`).toBeGreaterThan(
        0,
      );
      const row = rows.first();
      await expectNoSidewaysOverflow(row, `rail row at ${label}`);
      const status = row.getByText('Failed', { exact: true });
      await expect(status, `Failed status is hidden at ${label} in the Listen rail`).toBeVisible();
      expectInside(
        await box(status, 'Failed status'),
        railBox,
        `Failed status at ${label}`,
        'the Listen rail',
      );
    });
  });
}

test.describe('export queue row on desktop — 1280x900', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('modal: the row is one line with the status beside the title', async ({ page }) => {
    await openGenericModal(page);
    const job = await runExportToDone(page);
    await failTheJob(page, FAIL_REASON);
    await expect(job).toContainText(/Failed/);

    const rowRoot = job.locator('> div');
    const row = await box(rowRoot, 'row');
    expect(
      row.height,
      `desktop row is ${row.height}px tall, so it wrapped to several lines`,
    ).toBeLessThan(80);
    /* The title block is two lines (title + reason), so the status, centred on
       the row, sits a little under the title's own top. "Same line" means the
       status lies within the title block's vertical extent, not stacked below. */
    const titleBlock = await box(
      rowRoot.locator('span.font-semibold').first().locator('..'),
      'title block',
    );
    const status = await box(rowRoot.getByText('Failed', { exact: true }), 'Failed status');
    expect(status.y, 'desktop status starts above the title block').toBeGreaterThanOrEqual(
      titleBlock.y - SLACK,
    );
    expect(
      status.y + status.height,
      'desktop status ends below the title block, so it is stacked under the title instead of beside it',
    ).toBeLessThanOrEqual(titleBlock.y + titleBlock.height + SLACK);
  });
});
