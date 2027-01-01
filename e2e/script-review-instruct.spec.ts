/* fs-58 (#1041) — browser-level proof of the validate_instruct apply path:
 *
 *  1. Open the Solway Bay fixture book to the manuscript view.
 *  2. Add chapter 1's line 1 with an `instruct` via window.__store__ so
 *     the validate_instruct REPAIR has an existing instruct to act on — without
 *     it, T7's apply guard drops the repair and the diff row never renders (the
 *     fixture sentences ship with zero instruct fields).
 *  3. Click the per-chapter "Review Script" button.
 *  4. The ScriptReviewDiff modal opens (collapsed summary) with the mock
 *     validate_instruct suggestion; expanding chapter 1 reveals its "Instruct"
 *     type row.
 *  5. Accept (Apply) — that line's instruct becomes "a calm tone" via
 *     dispatchAcceptedOps → setSentenceInstruct; chapter 3's line 1 keeps none.
 *
 * Mock contract: `mockReviewScript` returns a deterministic op envelope including
 *   { id: 1, op: 'validate_instruct', newInstruct: 'a calm tone', rationale: '…' }
 * tagged chapter 1, so it resolves against chapter 1's line 1.
 */

import { test, expect } from '@playwright/test';
import { seedChapterOneLine } from './helpers';

/* Serial mode: store-injection + apply assertion depend on a specific chapter
   state; run sequentially so parallel workers can't collide on the shared
   in-memory Vite dev-server mock state. */
test.describe.configure({ mode: 'serial' });

type Store = {
  getState: () => {
    manuscript: {
      sentences: Array<{ id: number; chapterId: number; text: string; instruct?: string }>;
    };
  };
  dispatch: (action: unknown) => void;
};

test.describe('fs-58 — validate_instruct per-chapter accept flow (#1041)', () => {
  test('modal opens → Instruct row → accept → sentence instruct updated', async ({ page }) => {
    /* Navigate directly to the Solway Bay fixture book manuscript view.
       The URL names chapter 3, so the "per-chapter" review button is the one
       shown for it; the mock's suggestion is tagged chapter 1. */
    await page.goto('/#/books/sb/manuscript?chapter=3');

    /* Hydration signal: the chapter heading for chapter 3. */
    await expect(page.getByRole('heading', { name: /^Chapter \d+/i, level: 1 })).toBeVisible({
      timeout: 10_000,
    });

    /* Chapter 1's line 1, with an instruct: the validate_instruct REPAIR op only
       applies to a sentence that ALREADY has one; without this the apply guard
       drops it and no diff row renders. */
    await seedChapterOneLine(page, { instruct: 'shouting' });

    /* Click the per-chapter "Review Script" button; wait for the modal. */
    const reviewBtn = page.getByTestId('review-script-chapter');
    await expect(reviewBtn).toBeVisible({ timeout: 5_000 });
    await expect(reviewBtn).toBeEnabled();
    await reviewBtn.click();

    /* The ScriptReviewDiff modal opens once mockReviewScript resolves. */
    await expect(page.getByRole('heading', { name: /Script review suggestions/i })).toBeVisible({
      timeout: 10_000,
    });

    /* The summary opens collapsed. Expand every chapter row (the appliable
       validate_instruct op lands under whichever chapter the review tagged it),
       then assert its "Instruct" type row surfaces — chapter-agnostic so the
       test doesn't couple to the mock's chapter bookkeeping. */
    for (const row of await page.getByTestId(/^chapter-row-\d+$/).all()) {
      await row.click();
    }
    const instructType = page.getByTestId(/^type-row-\d+-validate_instruct$/);
    await expect(instructType).toBeVisible();
    await expect(instructType).toContainText('Instruct');

    /* The "Apply N selected" button is present and enabled. */
    const applyBtn = page.getByTestId('apply-button');
    await expect(applyBtn).toBeVisible();

    /* Accept: dispatchAcceptedOps fires setSentenceInstruct on chapter 1's
       line 1 with instruct: 'a calm tone'. */
    await applyBtn.click();

    /* Modal closes after Apply. */
    await expect(
      page.getByRole('heading', { name: /Script review suggestions/i }),
    ).toBeHidden({ timeout: 5_000 });

    /* Assert the instruct was updated to 'a calm tone'. */
    const instructs = await page.evaluate(() => {
      const store = (window as unknown as { __store__: Store }).__store__;
      return [1, 3].map(
        (chapterId) =>
          store.getState().manuscript.sentences.find((x) => x.id === 1 && x.chapterId === chapterId)
            ?.instruct ?? null,
      );
    });
    expect(instructs, "only chapter 1's line 1 gets the instruct").toEqual(['a calm tone', null]);
  });
});
