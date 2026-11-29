/* #4874 — the clone-voice wizard's capture step at phone, tablet and desktop
 * widths.
 *
 * Owner decision: the step is restyled with the app's existing label/field, tab
 * and button patterns, so no design decision is owed. This spec checks that the
 * restyled step stays usable under all three Playwright projects (chromium,
 * mobile-chrome, tablet-chrome): no horizontal overflow, the capture controls
 * inside the viewport and at least 44 px on a coarse pointer, and the upload,
 * consent, Continue path still works.
 *
 * Not a visual-baseline spec: layout is asserted from measured boxes.
 */

import { test, expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { waitForRouteReady } from '../helpers';

/* 44 px, less sub-pixel rounding. */
const MIN_TOUCH_PX = 43.5;

async function openCloneWizard(page: Page): Promise<void> {
  await page.goto('/#/voices');
  await waitForRouteReady(page);
  const myVoicesTab = page.getByRole('button', { name: 'My voices', exact: true });
  await expect(myVoicesTab).toBeVisible({ timeout: 20_000 });
  await myVoicesTab.click();
  await expect(page.getByTestId('voice-library-card-lib-pinned')).toBeVisible({ timeout: 10_000 });

  await page.getByTestId('my-voices-clone-cta').first().click();
  await expect(page.getByTestId('clone-voice-wizard')).toBeVisible();
}

async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => {
    const el = document.documentElement;
    return el.scrollWidth - el.clientWidth;
  });
  expect(overflow, 'horizontal page overflow').toBeLessThanOrEqual(1);
}

/* The wizard is a fixed overlay, so its overflow never reaches the page. Check
   the panel, and its body too: the body scrolls, so anything too wide inside it
   does not widen the panel. */
async function expectNoWizardOverflow(page: Page) {
  const panel = page.getByTestId('clone-voice-wizard').locator(':scope > div');
  const body = panel.locator(':scope > div.overflow-y-auto');
  for (const [name, box] of [
    ['dialog panel', panel],
    ['dialog body', body],
  ] as const) {
    const overflow = await box.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow, `${name} horizontal overflow`).toBeLessThanOrEqual(1);
  }
}

function isCoarsePointer(page: Page): Promise<boolean> {
  return page.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
}

async function measure(control: Locator, name: string) {
  await expect(control, `${name} visible`).toBeVisible();
  const box = await control.boundingBox();
  expect(box, `${name} has a box`).not.toBeNull();
  return box!;
}

test.describe('clone-voice capture step (#4874)', () => {
  /* A project's first test pays the dev server's cold load (the warm-up project
     only precedes chromium), which can use up the default 30 s on its own. */
  test.describe.configure({ timeout: 90_000 });

  test('layout before upload: no overflow, controls in view and touch-sized', async ({ page }) => {
    await openCloneWizard(page);

    await expectNoHorizontalScroll(page);
    await expectNoWizardOverflow(page);

    const tablist = page.getByRole('tablist', { name: 'Sample source' });
    const recordTab = tablist.getByRole('tab', { name: 'Record' });
    const uploadTab = tablist.getByRole('tab', { name: 'Upload' });
    await expect(uploadTab).toHaveAttribute('aria-selected', 'true');
    await expect(recordTab).toHaveAttribute('aria-selected', 'false');

    const controls: { name: string; control: Locator; checkWidth?: boolean }[] = [
      { name: 'Record tab', control: recordTab, checkWidth: true },
      { name: 'Upload tab', control: uploadTab, checkWidth: true },
      {
        name: 'Choose file button',
        control: page.getByRole('button', { name: 'Choose file' }),
        checkWidth: true,
      },
      { name: 'person name input', control: page.getByLabel('person name') },
      { name: 'relationship select', control: page.getByLabel('relationship') },
      {
        name: 'attest checkbox row',
        control: page
          .locator('label')
          .filter({ has: page.getByRole('checkbox', { name: 'I attest' }) }),
      },
      { name: 'Continue button', control: page.getByRole('button', { name: 'Continue' }) },
    ];

    const vw = page.viewportSize()!.width;
    const coarse = await isCoarsePointer(page);
    for (const { name, control, checkWidth } of controls) {
      const box = await measure(control, name);
      expect(box.x, `${name} clipped off the left (vw=${vw})`).toBeGreaterThanOrEqual(-1);
      expect(box.x + box.width, `${name} clipped off the right (vw=${vw})`).toBeLessThanOrEqual(
        vw + 1,
      );
      if (coarse) {
        expect(box.height, `${name} height under 44px (vw=${vw})`).toBeGreaterThanOrEqual(
          MIN_TOUCH_PX,
        );
        if (checkWidth) {
          expect(box.width, `${name} width under 44px (vw=${vw})`).toBeGreaterThanOrEqual(
            MIN_TOUCH_PX,
          );
        }
      }
    }
  });

  test('Record tab shows a touch-sized Record button', async ({ page }) => {
    await openCloneWizard(page);

    const recordTab = page.getByRole('tab', { name: 'Record' });
    await recordTab.click();
    await expect(recordTab).toHaveAttribute('aria-selected', 'true');

    /* Measured only, never clicked: CI has no microphone. */
    const box = await measure(
      page.getByRole('button', { name: 'Record', exact: true }),
      'recorder Record button',
    );
    if (await isCoarsePointer(page)) {
      expect(box.height, 'recorder Record button height under 44px').toBeGreaterThanOrEqual(
        MIN_TOUCH_PX,
      );
    }
  });

  test('upload, consent and Continue reach the Name step', async ({ page }) => {
    await openCloneWizard(page);

    /* Away to Record and back, so the upload runs on a re-mounted Upload tab. */
    await page.getByRole('tab', { name: 'Record' }).click();
    const uploadTab = page.getByRole('tab', { name: 'Upload' });
    await uploadTab.click();
    await expect(uploadTab).toHaveAttribute('aria-selected', 'true');

    await page.getByLabel('Upload audio').setInputFiles({
      name: 'sample.wav',
      mimeType: 'audio/wav',
      buffer: Buffer.from('RIFFfake-wav-bytes-for-mock-ingest'),
    });
    await expect(page.getByRole('textbox', { name: 'transcript' })).toHaveValue(
      'the quick brown fox jumped',
      { timeout: 10_000 },
    );

    await page.getByLabel('person name').fill('Me');
    await page.getByLabel('I attest').check();
    const continueButton = page.getByRole('button', { name: 'Continue' });
    await expect(continueButton).toBeEnabled();
    await continueButton.click();

    await expect(page.getByTestId('clone-voice-wizard-name')).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expectNoWizardOverflow(page);
  });
});
