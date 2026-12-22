import { createRequire } from 'node:module';
import { test, expect, type Page } from '@playwright/test';
import { waitForListenViewReady } from './helpers';

// e2e/ is an ESM package (e2e/package.json), so `require` has to be created.
const require = createRequire(import.meta.url);
// The hoisted `axe-core` is 3.5.6, which cannot parse the `oklab()` colours
// Tailwind emits for `text-ink/NN` (every such node reports as a contrast
// violation). Load the 4.x copy that `jest-axe` depends on instead.
const axePath = createRequire(require.resolve('jest-axe')).resolve('axe-core/axe.min.js');

/**
 * #5997 — axe, in a real browser, on the export modal.
 *
 * Two runs, at idle and again while an export is running:
 *  - page-level: the modal must not add a second `banner` or `contentinfo`
 *    landmark next to the app's own (a `<header>`/`<footer>` outside a
 *    sectioning element is exposed as one);
 *  - modal-level: all default rules over the modal itself.
 *
 * Plus the same page-level landmark check on the revision-diff view, whose
 * own `<header>`/`<footer>` were a second banner/contentinfo too.
 */

interface AxeViolation {
  id: string;
  nodes: { target: unknown[] }[];
}

async function runAxe(page: Page, context: object | null, options: object): Promise<string[]> {
  const violations = await page.evaluate(
    async ({ context, options }) => {
      const axe = (
        window as unknown as {
          axe: {
            run: (context: unknown, options: object) => Promise<{ violations: AxeViolation[] }>;
          };
        }
      ).axe;
      return (await axe.run(context ?? document, options)).violations;
    },
    { context, options },
  );
  return violations.map(
    (v) => `${v.id}: ${v.nodes.map((n) => JSON.stringify(n.target)).join(', ')}`,
  );
}

async function expectNoDuplicateLandmarks(page: Page, state: string): Promise<void> {
  const pageLevel = await runAxe(page, null, {
    runOnly: {
      type: 'rule',
      values: [
        'landmark-no-duplicate-banner',
        'landmark-no-duplicate-contentinfo',
        'landmark-unique',
      ],
    },
  });
  expect(pageLevel, `page-level axe violations (${state}):\n${pageLevel.join('\n')}`).toEqual([]);
}

/* The modal fades in (opacity) and its pills have `transition-colors`; a scan
   mid-way reads blended colours and reports false contrast failures (#6131).
   Infinite animations (progress pulses) never finish, so they are skipped. */
async function waitForModalAnimations(page: Page): Promise<void> {
  await page.getByTestId('export-audiobook-modal').evaluate(async (modal) => {
    const finite = modal
      .getAnimations({ subtree: true })
      .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime));
    await Promise.allSettled(finite.map((a) => a.finished));
  });
}

async function expectNoViolations(page: Page, state: string): Promise<void> {
  await waitForModalAnimations(page);
  await expectNoDuplicateLandmarks(page, state);

  const modalContext = {
    include: [['[data-testid="export-audiobook-modal"]']],
  };
  const modalLevel = await runAxe(page, modalContext, {});
  expect(modalLevel, `modal-level axe violations (${state}):\n${modalLevel.join('\n')}`).toEqual(
    [],
  );
}

test.describe('listen export — modal accessibility', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/#/books/sb/listen');
    await waitForListenViewReady(page, /Solway Bay/i);
  });

  test('has no axe violations at idle or while exporting', async ({ page }) => {
    await page
      .getByTestId('download-tile-m4b')
      .getByRole('button', { name: /Download/i })
      .click();

    const modal = page.getByTestId('export-audiobook-modal');
    await expect(modal).toBeVisible({ timeout: 10_000 });
    await page.addScriptTag({ path: axePath });

    await expectNoViolations(page, 'idle');

    await page.getByTestId('export-submit').click();
    await expect(page.getByTestId('export-cancel')).toBeVisible();

    await expectNoViolations(page, 'running');
  });
});

test.describe('revision-diff view — landmarks', () => {
  test('adds no second banner or contentinfo landmark', async ({ page }) => {
    await page.goto('/');
    await page
      .getByText(/Solway Bay/i)
      .first()
      .click({ timeout: 10_000 });
    await page.getByTestId('status-pill').click();
    await page
      .getByTestId('status-popover-revisions')
      .getByRole('button', { name: /\d+ revisions?/i })
      .click({ timeout: 10_000 });
    await expect(page.getByTestId('revision-diff-player')).toBeVisible({ timeout: 10_000 });
    await page.addScriptTag({ path: axePath });

    await expectNoDuplicateLandmarks(page, 'revision-diff');
  });
});
