import { createRequire } from 'node:module';
import { test, expect, type Page } from '@playwright/test';
import { waitForListenViewReady } from './helpers';

// e2e/ is an ESM package (e2e/package.json), so `require` has to be created.
const require = createRequire(import.meta.url);

/**
 * #5997 — axe, in a real browser, on the export modal.
 *
 * Two runs, at idle and again while an export is running:
 *  - page-level: the modal must not add a second `banner` or `contentinfo`
 *    landmark next to the app's own (a `<header>`/`<footer>` outside a
 *    sectioning element is exposed as one);
 *  - modal-level: all default rules over the modal itself.
 */

interface AxeViolation {
  id: string;
  nodes: { target: unknown[] }[];
}

async function runAxe(page: Page, selector: string | null, options: object): Promise<string[]> {
  const violations = await page.evaluate(
    async ({ selector, options }) => {
      const axe = (
        window as unknown as {
          axe: {
            run: (context: unknown, options: object) => Promise<{ violations: AxeViolation[] }>;
          };
        }
      ).axe;
      const context = selector ? document.querySelector(selector) : document;
      return (await axe.run(context, options)).violations;
    },
    { selector, options },
  );
  return violations.map(
    (v) => `${v.id}: ${v.nodes.map((n) => JSON.stringify(n.target)).join(', ')}`,
  );
}

async function expectNoViolations(page: Page, state: string): Promise<void> {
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

  const modalLevel = await runAxe(page, '[data-testid="export-audiobook-modal"]', {
    // color-contrast is switched on by #6019 once the modal's essential text is fixed
    rules: { 'color-contrast': { enabled: false } },
  });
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
    await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });

    await expectNoViolations(page, 'idle');

    await page.getByTestId('export-submit').click();
    await expect(page.getByTestId('export-cancel')).toBeVisible();

    await expectNoViolations(page, 'running');
  });
});
