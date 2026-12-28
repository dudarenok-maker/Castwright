/* #6420 -- a chapter that fails with recycle-storm or vram-spill toasts its
 * remediation and help link; a recycle storm also pauses the queue. Driven
 * through the real router, dispatcher and store; only the mock stream is told to
 * fail (`window.__mockGenFailure`). */

import { test, expect, type Page } from '@playwright/test';
import { goToConfirm, confirmTierPromptIfPresent, confirmCastAndReachManuscript } from './helpers';

/* Serial: the cold-boot analysis walk is long (same as generation-resume.spec.ts). */
test.describe.configure({ mode: 'serial' });

const REASON = 'The voice engine kept restarting.';
const REMEDIATION = 'Restart the voice engine, then retry the chapter.';

interface StoreState {
  chapters: { chapters: Array<{ id: number; state: string }> };
  queue: { paused: boolean };
}
type StoreWindow = {
  __store__: { getState: () => StoreState; dispatch: (a: unknown) => void };
};

async function chapterIdsIn(page: Page, state: string): Promise<number[]> {
  return page.evaluate(
    (wanted) =>
      (window as unknown as StoreWindow).__store__
        .getState()
        .chapters.chapters.filter((c) => c.state === wanted)
        .map((c) => c.id),
    state,
  );
}

async function startGenerationThatFails(page: Page, errorCode: string): Promise<void> {
  await goToConfirm(page);
  await confirmCastAndReachManuscript(page);
  await page.getByRole('button', { name: /^Generate$/ }).click();
  await expect(page).toHaveURL(/#\/books\/.+\/generate/);

  /* Reconcile the fixture's stale `in_progress` chapter, as queue-boot.ts does. */
  await page.evaluate(() => {
    const store = (window as unknown as StoreWindow).__store__;
    store.dispatch({
      type: 'chapters/setChapters',
      payload: store
        .getState()
        .chapters.chapters.map((c) =>
          c.state === 'in_progress' ? { ...c, state: 'queued', progress: 0 } : c,
        ),
    });
  });
  /* A second queued chapter is what would be claimed next if the pause failed. */
  expect((await chapterIdsIn(page, 'queued')).length).toBeGreaterThan(1);

  await page.evaluate((failure) => {
    (window as unknown as { __mockGenFailure: unknown }).__mockGenFailure = failure;
  }, { errorCode, errorReason: REASON, remediation: REMEDIATION });

  await page.getByTestId('generation-view-resume').click();
  await confirmTierPromptIfPresent(page);
}

function toast(page: Page, text: string | RegExp) {
  return page.getByRole('status').locator(':scope > div').filter({ hasText: text });
}

async function expectFailureToast(page: Page, errorCode: string) {
  const failure = toast(page, REASON);
  await expect(failure).toBeVisible();
  await expect(failure).toContainText('What to do:');
  await expect(failure).toContainText(REMEDIATION);
  await expect(failure.getByRole('link', { name: 'More help' })).toHaveAttribute(
    'href',
    `#/help?code=${errorCode}`,
  );
  return failure;
}

test.describe('Chapter failure toasts (#6420)', () => {
  test('a recycle storm toasts the failure and the paused queue, and claims nothing else', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await startGenerationThatFails(page, 'recycle-storm');

    await expectFailureToast(page, 'recycle-storm');
    await expect(toast(page, /^Queue paused/)).toBeVisible();
    expect(
      await page.evaluate(
        () => (window as unknown as StoreWindow).__store__.getState().queue.paused,
      ),
    ).toBe(true);

    /* Two-and-a-half mock ticks: long enough for a claimed chapter to show. */
    const runningAfterFailure = await chapterIdsIn(page, 'in_progress');
    await page.waitForTimeout(3_000);
    expect(await chapterIdsIn(page, 'in_progress')).toEqual(runningAfterFailure);
    expect(runningAfterFailure).toEqual([]);
  });

  test('a vram spill toasts the failure without pausing the queue', async ({ page }) => {
    test.setTimeout(60_000);
    await startGenerationThatFails(page, 'vram-spill');

    const failure = await expectFailureToast(page, 'vram-spill');
    await expect(toast(page, /^Queue paused/)).toHaveCount(0);

    await failure.getByRole('link', { name: 'More help' }).click();
    await expect(page).toHaveURL(/#\/help\?code=vram-spill$/);
    await expect(page.locator('#vram-spill')).toHaveAttribute('data-focused', 'true');
  });
});
