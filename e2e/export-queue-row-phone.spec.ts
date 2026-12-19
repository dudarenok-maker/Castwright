import { test, expect, type Locator, type Page } from '@playwright/test';
import { waitForListenViewReady } from './helpers';

/**
 * #6016 — the export queue row stays usable on a phone.
 *
 * The row is a container-query size container: it stacks status, error reason
 * and actions under the title whenever ITS OWN width is under 784 px (the
 * six-column grid's 664 px of tracks plus room for the title), instead of
 * clipping them. The export modal's card is never wider than 624 px, so it
 * stacks at every viewport; the viewport width is irrelevant. This spec
 * proves it in a real browser, in both places the shared row renders:
 *  - the export modal's active-job row (a done row, then the same job turned
 *    failed with an error reason);
 *  - the Listen view's export queue rail.
 *
 * At 412 px and coarse-pointer 360 px every part of the row is visible and
 * inside its container, the row does not overflow sideways, and (360 coarse)
 * each action button is a 44x44 touch target. At 640, 700 and 1280 px (landscape
 * phones, tablets, desktop) the title and reason keep real width, nothing
 * overflows sideways and the actions stay inside the card, in the modal and the
 * rail. Viewports follow e2e/exports-cancel-position.spec.ts.
 *
 * A failed job: mock mode has no path that fails an export, so once the mock
 * job is done the spec turns that job into a failed one through `window.__store__`, the same job record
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

/** Turn the done job in the store into a running one with a progress bar. The state
 *  lasts ONE poll interval (~900 ms): the dispatch restarts the poller and the mock
 *  writes the job back to done. Re-assert "Running" after measuring. */
async function runTheJob(page: Page) {
  await page.evaluate(() => {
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
      payload: {
        ...job,
        status: 'in_progress',
        progress: 0.4,
        downloadUrl: null,
        completedAt: null,
      },
    });
  });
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
        .getByTestId('export-footer')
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

/* #6016 pass 2 (owner ruling): the stacked row is compact (title and reason, then
   size, time, status and actions on one wrapping line, about 100-110 px) so on a
   landscape phone the job row pinned outside the modal's scroller does not eat
   the body or push the footer past the modal's clipped edge. iPhone 13 landscape
   is 844x390 with a coarse pointer, the tightest case (44 px touch targets). */
const MAX_STACKED_ROW = 120;
const MIN_SCROLLER = 60;
test.describe('export modal job row on a landscape phone — 844x390 coarse', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test('the footer stays inside the modal, the scroller keeps room and the row is compact', async ({
    page,
  }) => {
    await openGenericModal(page);
    const job = await runExportToDone(page);
    const modal = page.getByTestId('export-audiobook-modal');
    const footer = modal.getByTestId('export-footer');
    const scroller = modal.locator('div.overflow-y-auto.min-h-0').first();

    const row = await box(job, 'job row');
    expect(row.height, `stacked row is ${row.height}px tall`).toBeLessThanOrEqual(MAX_STACKED_ROW);
    expectInside(await box(footer, 'footer'), await box(modal, 'modal'), 'the footer', 'the modal');
    const body = await box(scroller, 'modal scroller');
    expect(
      body.height,
      `modal scroller is ${body.height}px tall, under ${MIN_SCROLLER}px`,
    ).toBeGreaterThanOrEqual(MIN_SCROLLER);

    /* The running row is the state the user sees longest, and carries the progress
       bar: turn the (terminal) job back into a running one and hold it to the same
       bounds (pass 3: it was 122 px with a 55 px scroller). */
    await runTheJob(page);
    await expect(job).toContainText(/Running/);
    const running = await box(job, 'running job row');
    expect(running.height, `running row is ${running.height}px tall`).toBeLessThanOrEqual(
      MAX_STACKED_ROW,
    );
    expectInside(await box(footer, 'footer'), await box(modal, 'modal'), 'the footer', 'the modal');
    const runningBody = await box(scroller, 'modal scroller');
    // The running state lasts one poll interval: prove it was still running when measured.
    await expect(job).toContainText(/Running/);
    expect(
      runningBody.height,
      `modal scroller is ${runningBody.height}px tall while running, under ${MIN_SCROLLER}px`,
    ).toBeGreaterThanOrEqual(MIN_SCROLLER);

    await failTheJob(page, FAIL_REASON);
    await expect(job).toContainText(/Failed/);
    const failed = await box(job, 'failed job row');
    expect(failed.height, `failed row is ${failed.height}px tall`).toBeLessThanOrEqual(
      MAX_STACKED_ROW,
    );
    expectInside(await box(footer, 'footer'), await box(modal, 'modal'), 'the footer', 'the modal');
  });
});

/* #6016 pass 4: the stacked progress bar is pinned in the row's bottom padding and
   must stay clear of the card's rounded corners (40 px modal, 56 px rail), or the
   first and last tenth of an export draw no fill. Dispatch and measure in ONE
   evaluate (the running state lasts a single poll interval): hit-test the fill's
   first and last pixel with elementFromPoint. */
async function fillEndsHit(page: Page, scope: string, progress: number) {
  return page.evaluate(
    async ({ scope, progress }) => {
      type Job = Record<string, unknown>;
      const w = window as unknown as {
        __store__: {
          getState: () => { exports: { byBookId: Record<string, Job[]> } };
          dispatch: (a: unknown) => void;
        };
      };
      const [job] = Object.values(w.__store__.getState().exports.byBookId).flat();
      w.__store__.dispatch({
        type: 'exports/exportUpdated',
        payload: { ...job, status: 'in_progress', progress, downloadUrl: null, completedAt: null },
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null))));
      const root = document.querySelector(`[data-testid="${scope}"]`)!;
      const fills = root.querySelectorAll('.pulse-bar');
      const fill = fills[fills.length - 1] as HTMLElement | undefined;
      if (!fill) return { error: 'no progress fill rendered', running: false };
      /* The fill's own row (the @container wrapper), not the scope root: the rail's
         root carries a "Running (N)" filter chip that is there whatever the row shows. */
      const row = fill.closest('[class~="@container"]');
      const r = fill.getBoundingClientRect();
      const y = r.top + r.height / 2;
      const hit = (x: number) => {
        const el = document.elementFromPoint(x, y);
        return !!el && fill.contains(el);
      };
      return {
        running: /Running/.test(row?.textContent ?? ''),
        width: r.width,
        first: hit(r.left + 0.5),
        last: hit(r.right - 0.5),
      };
    },
    { scope, progress },
  );
}

for (const progress of [0.02, 0.98]) {
  test.describe(`export queue progress fill at ${progress} — 360x640 coarse`, () => {
    test.use({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });

    test('modal: the fill is visible at both ends', async ({ page }) => {
      await openGenericModal(page);
      await runExportToDone(page);
      const m = await fillEndsHit(page, 'export-active-job', progress);
      expect(m, `fill measured: ${JSON.stringify(m)}`).toMatchObject({
        running: true,
        first: true,
        last: true,
      });
    });

    test('listen rail: the last row shows the fill at both ends', async ({ page }) => {
      await openGenericModal(page);
      await runExportToDone(page);
      await page
        .getByTestId('export-audiobook-modal')
        .getByTestId('export-footer')
        .getByRole('button', { name: 'Close', exact: true })
        .click();
      await expect(page.getByTestId('export-audiobook-modal')).toBeHidden();
      await page.getByTestId('export-queue-rail').scrollIntoViewIfNeeded();
      const m = await fillEndsHit(page, 'export-queue-rail', progress);
      expect(m, `fill measured: ${JSON.stringify(m)}`).toMatchObject({
        running: true,
        first: true,
        last: true,
      });
    });
  });
}

/* Wider than a phone, narrower than the row's own container threshold: the
   modal's job card is never wider than 624px, so the row must stack there at
   every viewport, and the title and reason must keep real width (#6016 review:
   the six-column grid used to squeeze them to 0px from 640px up). */
async function expectTitleAndReasonReadable(row: Locator, where: string, reason: string) {
  const title = await box(row.locator('span.font-semibold').first(), 'title');
  expect(title.width, `title is ${title.width}px wide in ${where}`).toBeGreaterThan(0);
  const r = await box(row.getByText(reason), 'error reason');
  expect(r.width, `error reason is ${r.width}px wide in ${where}`).toBeGreaterThan(0);
}

async function expectRowFits(row: Locator, where: string) {
  await expectNoSidewaysOverflow(row, where);
  await expectNoSidewaysOverflow(row.locator('> div').first(), `${where} grid`);
}

for (const vp of [
  { width: 640, height: 900 },
  { width: 700, height: 900 },
  { width: 1280, height: 900 },
]) {
  const label = `${vp.width}x${vp.height}`;
  test.describe(`export queue row at tablet and desktop widths — ${label}`, () => {
    test.use({ viewport: vp });

    test('modal: the failed row stacks, shows its reason and keeps its actions inside the card', async ({
      page,
    }) => {
      await openGenericModal(page);
      const job = await runExportToDone(page);
      await failTheJob(page, FAIL_REASON);
      await expect(job).toContainText(/Failed/);

      const rowRoot = job.locator('> div');
      const where = `the export modal at ${label}`;
      await expectRowFits(rowRoot, where);
      await expectTitleAndReasonReadable(rowRoot, where, FAIL_REASON);
      await expectRowParts(rowRoot, await box(job, 'job card'), where, label, {
        status: 'Failed',
        reason: FAIL_REASON,
      });
    });

    test('listen rail: the failed row shows its reason and does not overflow', async ({ page }) => {
      await openGenericModal(page);
      await runExportToDone(page);
      await failTheJob(page, FAIL_REASON);
      await page
        .getByTestId('export-audiobook-modal')
        .getByTestId('export-footer')
        .getByRole('button', { name: 'Close', exact: true })
        .click();
      await expect(page.getByTestId('export-audiobook-modal')).toBeHidden();

      const rail = page.getByTestId('export-queue-rail');
      await rail.scrollIntoViewIfNeeded();
      const row = rail.locator('div.divide-y > div').first();
      const where = `the Listen rail at ${label}`;
      await expectRowFits(row, where);
      await expectTitleAndReasonReadable(row, where, FAIL_REASON);
      /* The row keys its layout to its own width: at 1280 the rail is wide enough
         for the six-column grid, so it must be one line (asserted, not skipped, so
         narrowing the rail fails here); at 640 and 700 it stays stacked. */
      const rowBox = await box(row, 'rail row');
      if (vp.width >= 1280) {
        expect(
          rowBox.width,
          `rail row is ${rowBox.width}px wide at ${label}`,
        ).toBeGreaterThanOrEqual(784);
        expect(
          rowBox.height,
          `rail row is ${rowBox.height}px tall at ${label}, so it did not use the one-line grid`,
        ).toBeLessThan(80);
      } else {
        expect(rowBox.width, `rail row is ${rowBox.width}px wide at ${label}`).toBeLessThan(784);
      }
      await expectRowParts(row, await box(rail, 'export queue rail'), where, label, {
        status: 'Failed',
        reason: FAIL_REASON,
      });
    });
  });
}

/* #6068 — the modal row's Retry and Remove are wired. */
test.describe('export modal job row actions (#6068)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("a failed job's row Retry starts a new job; its row Remove returns the modal to the picker", async ({
    page,
  }) => {
    await openGenericModal(page);
    const job = await runExportToDone(page);
    await failTheJob(page, FAIL_REASON);
    await expect(job).toContainText(/Failed/);

    const retry = job.getByTitle('Retry');
    const remove = job.getByTitle('Remove');
    await expect(retry).toBeEnabled();
    await expect(remove).toBeEnabled();

    /* Retry: the failed job is replaced by a new one that runs to done. */
    await retry.click();
    await expect(page.getByTestId('export-active-job')).toContainText(/Done/, { timeout: 15_000 });
    await expect(page.getByTestId('export-active-job')).not.toContainText(/Failed/);

    /* Fail the new job too, then Remove: the picker comes back. */
    await failTheJob(page, FAIL_REASON);
    await expect(page.getByTestId('export-active-job')).toContainText(/Failed/);
    await page.getByTestId('export-active-job').getByTitle('Remove').click();
    await expect(page.getByTestId('export-active-job')).toBeHidden();
    await expect(page.getByTestId('export-submit')).toBeEnabled();
  });
});
