/* #5270 - the cast roster keeps following a running analysis after the
 * analysing view is left.
 *
 * The analysis-stream middleware consumes the run's roster frames, so leaving
 * for the Cast view while the roster is still growing does not strand the slice
 * on the last frame the analysing view applied before it unmounted.
 *
 * The mock seams this relies on (src/lib/api.ts): `mockAnalyseManuscript` grows
 * the roster in thirds through `onCastUpdate` during phase 0, a second call for
 * the same manuscript (the middleware's handle) joins the live run, and
 * `window.__castwrightMockAnalysisHold` keeps the finished run open and the book
 * busy until released.
 *
 * Why browser-level: the view unmount -> middleware handle -> slice -> Cast view
 * chain crosses the router, real timers and the stream middleware together. */

import { test, expect } from '@playwright/test';
import { goToConfirm, waitForRouteReady } from './helpers';

type Win = {
  __store__: {
    getState: () => {
      cast: { characters: Array<{ id: string; name: string }> };
      analysis: { activeStream: { phaseId: number } | null };
    };
    dispatch: (action: unknown) => unknown;
  };
  __castwrightMockAnalysisHold?: Promise<void>;
  __castwrightReleaseAnalysis?: () => void;
};

const BOOK = 'ns';

test('the cast roster keeps following a run after the analysing view is left', async ({ page }) => {
  /* A finished first run, then a second run started from the analysing view. */
  await goToConfirm(page);
  await page.evaluate((id) => {
    location.hash = `#/books/${id}/analysing`;
  }, BOOK);
  const start = page.getByRole('button', { name: /Start analysis/i });
  await expect(start).toBeVisible({ timeout: 10_000 });
  /* Drain the cast save the first run may still have queued, so the second run
     starts from a settled book (as in cast-analysis-lock.spec.ts). */
  await page.evaluate(async (id) => {
    const { flushBookPersistence } = await import('/src/store/persistence-middleware.ts');
    await ((window as unknown as Win).__store__.dispatch(flushBookPersistence(id)) as Promise<void>);
  }, BOOK);
  const canned = await page.evaluate(async () => {
    const { ANALYSIS_NORTHERN_STAR } = await import('/src/mocks/canned-data.ts');
    return ANALYSIS_NORTHERN_STAR.characters.map((c) => ({ id: c.id, name: c.name }));
  });
  /* Hold the finished mock run open (busy stays `['analysis']`) until the spec
     has made its during-run assertions. */
  await page.evaluate(() => {
    const w = window as unknown as Win;
    w.__castwrightMockAnalysisHold = new Promise<void>((resolve) => {
      w.__castwrightReleaseAnalysis = resolve;
    });
  });
  await start.click();

  /* A partial roster frame has landed and the middleware's own handle is open
     (leaving before it opens is the first-tick window, not this test's subject). */
  await page.waitForFunction(
    ([bookId, total]) => {
      const store = (window as unknown as Win).__store__;
      const state = store.getState();
      const have = state.cast.characters.length;
      return (
        !!state.analysis.activeStream &&
        store.dispatch({ type: 'analysisStream/isLive', payload: bookId }) === true &&
        have > 0 &&
        have < (total as number)
      );
    },
    [BOOK, canned.length] as const,
    { polling: 'raf', timeout: 10_000 },
  );

  /* Leave for the Cast view at once, while the roster is still growing. */
  await page.evaluate((id) => {
    location.hash = `#/books/${id}/cast`;
  }, BOOK);
  await waitForRouteReady(page);

  /* With the run still held open, the slice reaches every canned character id. */
  await page.waitForFunction(
    (ids) => {
      const have = (window as unknown as Win).__store__.getState().cast.characters.map((c) => c.id);
      return ids.every((id) => have.includes(id));
    },
    canned.map((c) => c.id),
    { timeout: 10_000 },
  );
  const last = canned[canned.length - 1];
  await expect(page.getByTestId(`cast-row-${last.id}`)).toContainText(last.name);
  const banner = page.getByTestId('cast-edits-paused-banner');
  await expect(banner.first()).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as Win).__store__.getState().analysis.activeStream !== null,
    ),
  ).toBe(true);

  /* Let the run end so no live run is left behind. */
  await page.evaluate(() => (window as unknown as Win).__castwrightReleaseAnalysis?.());
  await expect(banner).toHaveCount(0, { timeout: 30_000 });
});
