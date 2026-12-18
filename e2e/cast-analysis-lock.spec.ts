/* Plan 291 (#4031), Task 21 - the per-book cast gate, in a real browser.
 *
 * While a book's re-analysis runs, its cast is read-only: the paused banner
 * shows, the controls that would save a cast change are aria-disabled, and
 * nothing is PUT. When the run ends the cast is re-read from disk and edits save
 * again, carrying the whole roster.
 *
 * The mock seams this relies on (src/lib/api.ts): `mockAnalyseManuscript` emits
 * `onCastUpdate` roster frames and registers its book in `MOCK_RUNNING_ANALYSIS`,
 * `mockGetBookBusy` answers `['analysis']` for that book while it runs, and
 * `mockPutBookState` records every PUT on `window.__castwrightMockCalls`.
 *
 * Why browser-level: the frame -> gate -> disabled control -> busy poll ->
 * re-hydrate -> persisted rename chain crosses redux, the router, the stream
 * middleware and the persistence middleware's timers, which jsdom misreports.
 * The same chain is replayed against the recorded server frames in
 * src/store/cast-gate.replay.test.ts. */

import { test, expect, type Page } from '@playwright/test';
import { goToConfirm, waitForRouteReady } from './helpers';

type MockCall = {
  name: string;
  bookId: string;
  req: { slice: string; patch: { characters?: Array<{ id: string; name: string }> } };
};
type Win = {
  __store__: {
    getState: () => {
      cast: {
        characters: Array<{ id: string; name: string }>;
        analysisEra?: Record<string, unknown>;
      };
      notifications: { toasts: Array<{ dedupeKey?: string }> };
      analysis: { activeStream: { phaseId: number } | null };
    };
    dispatch: (action: unknown) => void;
  };
  __castwrightMockCalls?: MockCall[];
  __castwrightMockAnalysisHold?: Promise<void>;
  __castwrightReleaseAnalysis?: () => void;
};

const BOOK = 'ns';

/* The PUT log from index `from` on, as `id:name` per cast row, cast PUTs only. */
const castPutsSince = (page: Page, from: number) =>
  page.evaluate(
    ([bookId, start]) =>
      ((window as unknown as Win).__castwrightMockCalls ?? [])
        .slice(start as number)
        .filter((c) => c.bookId === bookId && c.req.slice === 'cast')
        .map((c) => (c.req.patch.characters ?? []).map((ch) => `${ch.id}:${ch.name}`)),
    [BOOK, from] as const,
  );

const putCount = (page: Page) =>
  page.evaluate(() => (window as unknown as Win).__castwrightMockCalls?.length ?? 0);

test('while a re-analysis runs the cast is read-only and nothing is saved; when it ends the cast re-loads and a rename saves the whole roster once', async ({
  page,
}) => {
  /* A finished first run, then a second run started from the analysing view. */
  await goToConfirm(page);
  await page.evaluate((id) => {
    location.hash = `#/books/${id}/analysing`;
  }, BOOK);
  const start = page.getByRole('button', { name: /Start analysis/i });
  await expect(start).toBeVisible({ timeout: 10_000 });
  /* The first run's roster can still have a cast save queued behind the
     persistence debounce; the gate's rise flush (cast-gate.ts, by design) sends
     it the moment the second run starts, so it would be counted as a write made
     DURING the run. Drain the book's queue first (the flush resolves once every
     queued save has landed), then take the baseline. */
  await page.evaluate(async (id) => {
    const { flushBookPersistence } = await import('/src/store/persistence-middleware.ts');
    await ((window as unknown as Win).__store__.dispatch(
      flushBookPersistence(id),
    ) as unknown as Promise<void>);
  }, BOOK);
  const putsBeforeRun = await putCount(page);
  /* Hold the finished mock run open (busy stays `['analysis']`) until the spec
     has made its during-run assertions; see the seam in mockAnalyseManuscript. */
  await page.evaluate(() => {
    const w = window as unknown as Win;
    w.__castwrightMockAnalysisHold = new Promise<void>((resolve) => {
      w.__castwrightReleaseAnalysis = resolve;
    });
  });
  await start.click();

  /* The mock's roster frames reach the analysing view and latch the gate. */
  await page.waitForFunction(
    (id) => {
      const era = (window as unknown as Win).__store__.getState().cast.analysisEra;
      return !!era && id in era;
    },
    BOOK,
    { timeout: 10_000 },
  );

  /* This spec's subject is the gate, so it still waits for phase 1 (the last roster frame has
     landed, #5161) before leaving and keeps asserting the whole roster, independent of the
     roster-follows-run behaviour that cast-roster-follows-run.spec.ts covers. */
  await page.waitForFunction(
    () =>
      ((window as unknown as Win).__store__.getState().analysis.activeStream?.phaseId ?? 0) >= 1,
    undefined,
    { timeout: 15_000 },
  );

  /* Leave for the Cast view while the run is still going. */
  await page.evaluate((id) => {
    location.hash = `#/books/${id}/cast`;
  }, BOOK);
  await waitForRouteReady(page);
  const banner = page.getByTestId('cast-edits-paused-banner');
  await expect(banner.first()).toBeVisible({ timeout: 10_000 });

  /* The run's last roster frame has landed in the slice (the mock grows the
     cast in thirds; the final frame is the whole canned roster). */
  const frameRoster = await page.evaluate(async () => {
    const { ANALYSIS_NORTHERN_STAR } = await import('/src/mocks/canned-data.ts');
    return ANALYSIS_NORTHERN_STAR.characters.map((c) => c.id);
  });
  await page.waitForFunction(
    (ids) => {
      const have = (window as unknown as Win).__store__.getState().cast.characters.map((c) => c.id);
      return ids.every((id) => have.includes(id));
    },
    frameRoster,
    { timeout: 10_000 },
  );

  /* Voice-assign is disabled and does not start a tap-assign. */
  const assign = page.getByRole('button', { name: /^Assign .+ to a character$/ }).first();
  await expect(assign).toHaveAttribute('aria-disabled', 'true');
  /* Playwright treats aria-disabled as not actionable; force the click through. */
  await assign.click({ force: true });
  await expect(page.getByTestId('tap-assign-banner')).toHaveCount(0);

  /* Confirm opens the profile drawer from a card. Its Save and rename are
     disabled; clicking rename opens nothing. */
  await page.evaluate((id) => {
    location.hash = `#/books/${id}/confirm`;
  }, BOOK);
  await waitForRouteReady(page);
  await page.getByRole('button', { name: /Open profile for Captain Halloran/i }).click();
  const drawer = page.getByRole('dialog', { name: / profile$/ });
  const rename = drawer.getByRole('button', { name: 'Rename character' });
  await expect(rename).toHaveAttribute('aria-disabled', 'true');
  await expect(drawer.getByRole('button', { name: /^Save changes$/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  /* The drawer slides in over 0.28 s (translateX); a forced click while it is
     still off-screen throws "Element is outside of the viewport". */
  await expect(rename).toBeInViewport();
  await rename.click({ force: true });
  await expect(drawer.getByRole('textbox', { name: 'Character name' })).toHaveCount(0);

  /* R57 (PR #4103 pass 5b) — the server refuses a merge mid-run (R55), so the drawer's
     merge controls are disabled too: both downgrades and an in-book Merge. A forced
     click merges nothing (the mock merge answers an empty roster, which would empty
     the slice and close the drawer). */
  for (const name of ['Downgrade to Unknown male', 'Downgrade to Unknown female'])
    await expect(drawer.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
  await drawer.getByRole('button', { name: /Merge Captain into another character/i }).click();
  await drawer.getByRole('button', { name: /Merge target/i }).click();
  await page
    .getByRole('dialog', { name: /Reassign speaker/i })
    .getByRole('option')
    .first()
    .click();
  const merge = drawer.getByRole('button', { name: /^Merge$/ });
  await expect(merge).toHaveAttribute('aria-disabled', 'true');
  await merge.click({ force: true });
  await drawer.getByRole('button', { name: 'Downgrade to Unknown male' }).click({ force: true });
  await page.waitForTimeout(300);
  await expect(drawer.getByRole('button', { name: 'Rename character' })).toBeVisible();
  expect(
    await page.evaluate(() =>
      (window as unknown as Win).__store__
        .getState()
        .cast.characters.some((c) => c.name === 'Captain Halloran'),
    ),
  ).toBe(true);

  /* Back on the Cast view for the release: the Confirm route does an entry read
     of its own when the gate lifts, which would mask a gate that never
     re-hydrated. The Cast view has no read of its own. */
  await page.evaluate((id) => {
    location.hash = `#/books/${id}/cast`;
  }, BOOK);
  await waitForRouteReady(page);
  await expect(banner.first()).toBeVisible({ timeout: 10_000 });

  /* The controls only stop OFFERING a change; the persistence middleware is
     what refuses it. A cast edit dispatched straight at the store (no control
     involved) builds no save and raises the one read-only toast. The reducer
     still applies it to the slice, so the re-read after the run must wipe it. */
  await page.evaluate(() => {
    const w = window as unknown as Win;
    const target = w.__store__.getState().cast.characters[0];
    w.__store__.dispatch({
      type: 'cast/renameCharacter',
      payload: { characterId: target.id, name: 'Bypassed edit' },
    });
  });
  await page.waitForFunction(() =>
    (window as unknown as Win).__store__
      .getState()
      .notifications.toasts.some((t) => t.dedupeKey === 'cast-read-only'),
  );

  /* Nothing was written while the run was live. */
  expect(await putCount(page)).toBe(putsBeforeRun);

  /* Let the mock run resolve: its busy clears, the gate re-reads the cast. */
  await page.evaluate(() => (window as unknown as Win).__castwrightReleaseAnalysis?.());
  await expect(banner).toHaveCount(0, { timeout: 30_000 });
  await page.waitForFunction(
    (id) => {
      const era = (window as unknown as Win).__store__.getState().cast.analysisEra;
      return !era || !(id in era);
    },
    BOOK,
    { timeout: 10_000 },
  );
  /* The slice now holds what the mock serves for the book, field by field: the
     re-read landed (a gate that cleared without hydrating would leave the
     refused 'Bypassed edit' in the slice and in every later PUT). */
  const disk = await page.evaluate(async () => {
    const { api } = await import('/src/lib/api.ts');
    const res = await api.getBookState('ns');
    return (res?.cast?.characters ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      role: c.role,
      aliases: c.aliases ?? [],
    }));
  });
  expect(disk.length).toBeGreaterThanOrEqual(4);
  const sliceFields = () =>
    page.evaluate(() =>
      (window as unknown as Win).__store__.getState().cast.characters.map((c) => ({
        id: c.id,
        name: c.name,
        role: (c as unknown as { role?: string }).role,
        aliases: (c as unknown as { aliases?: string[] }).aliases ?? [],
      })),
    );
  expect(await sliceFields()).toEqual(disk);
  const roster = disk.map((c) => c.id);
  expect(disk.some((c) => c.name === 'Bypassed edit')).toBe(false);

  /* Confirm's arrival runs the app's own voice match, which writes the roster
     once (the mock takes 450 ms, the debounce is 500 ms); let it settle before
     renaming. */
  await page.evaluate((id) => {
    location.hash = `#/books/${id}/confirm`;
  }, BOOK);
  await waitForRouteReady(page);
  await expect
    .poll(async () => (await castPutsSince(page, putsBeforeRun)).length, { timeout: 10_000 })
    .toBeGreaterThanOrEqual(1);

  /* A rename now persists. Only the PUT carrying the new name is the edit. */
  await page.getByRole('button', { name: /Open profile for Captain Halloran/i }).click();
  const renameNow = page
    .getByRole('dialog', { name: / profile$/ })
    .getByRole('button', { name: 'Rename character' });
  await expect(renameNow).not.toHaveAttribute('aria-disabled', 'true');
  await renameNow.click();
  const input = drawer.getByRole('textbox', { name: 'Character name' });
  await expect(input).toHaveValue('Captain Halloran');
  await input.fill('Admiral Halloran');
  await input.press('Enter');

  const renamedPuts = async () =>
    (await castPutsSince(page, putsBeforeRun)).filter((p) =>
      p.some((r) => r.endsWith(':Admiral Halloran')),
    );
  await expect.poll(async () => (await renamedPuts()).length, { timeout: 10_000 }).toBe(1);

  /* ...and stays one: a late second PUT carrying the rename is caught. */
  await expect(
    page.waitForFunction(
      (start) =>
        ((window as unknown as Win).__castwrightMockCalls ?? [])
          .slice(start)
          .filter(
            (c) =>
              c.req.slice === 'cast' &&
              (c.req.patch.characters ?? []).some((ch) => ch.name === 'Admiral Halloran'),
          ).length > 1,
      putsBeforeRun,
      { timeout: 1500 },
    ),
    // Only the wait's own timeout proves no second PUT came; any other error must fail.
  ).rejects.toThrow(/Timeout/);

  /* Every cast PUT since the run began carried every row of the re-read roster,
     and none carries the refused edit. */
  const puts = await castPutsSince(page, putsBeforeRun);
  for (const p of puts) {
    expect(p.map((r) => r.split(':')[0])).toEqual(roster);
    expect(p.some((r) => r.endsWith(':Bypassed edit'))).toBe(false);
  }
  expect(await renamedPuts()).toHaveLength(1);
});
