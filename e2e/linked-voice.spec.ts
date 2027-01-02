import { test, expect, type Locator, type Page } from '@playwright/test';
import { waitForRouteReady } from './helpers';

/**
 * #6391 (plan 317) — a linked character takes the voice of the one she is linked
 * to, and a ready-made voice picked for her asks "whole series or only this book".
 *
 * Why browser-level: drawer → link route → cast mirror → drawer → reload, and
 * drawer → picker → question → drawer, cross the merge picker, the layout's link
 * handler, the cast slice and the persistence flush.
 *
 * Mock fixtures: Marcus in "The Northern Star" (ns) is linked to Solway Bay. A
 * hand link to its roster's Captain James Halloran brings his Coqui voice.
 */

const NAME = 'Marcus the Cook';
const LINKED_VOICE = 'Damien Black';
const PICKED_VOICE = 'Ana Florence';

const drawerOf = (page: Page): Locator => page.getByRole('dialog', { name: `${NAME} profile` });

const picker = (page: Page): Locator =>
  drawerOf(page).getByRole('button', { name: /^Model voice override/ });

async function openDrawer(page: Page): Promise<Locator> {
  await page.goto('/#/books/ns/cast?profile=marcus');
  await waitForRouteReady(page);
  const drawer = drawerOf(page);
  await expect(drawer).toBeVisible();
  return drawer;
}

async function linkByHand(page: Page): Promise<void> {
  const drawer = await openDrawer(page);
  await expect(picker(page)).not.toContainText(LINKED_VOICE);
  await drawer.getByRole('button', { name: /Merge Marcus into another character/i }).click();
  await drawer.getByRole('button', { name: /Merge target/i }).click();
  await page
    .getByRole('dialog', { name: /Reassign speaker/i })
    .getByRole('option', { name: /Captain James Halloran.*Solway Bay/i })
    .click();
  await drawer.getByRole('button', { name: /^Link$/ }).click();
  await expect(drawer).toBeHidden();
}

/* The drawer names the linked book and the voice that came through the link. */
async function expectVoice(page: Page, voice: string): Promise<void> {
  await expect(drawerOf(page).getByText(/Matched from Solway Bay · 100%/)).toBeVisible();
  await expect(picker(page)).toContainText(voice);
}

async function pickVoice(page: Page, voice: string): Promise<Locator> {
  await picker(page).click();
  await page.getByRole('option', { name: new RegExp(`^${voice}`) }).click();
  const question = page.getByTestId('pick-question-dialog');
  await expect(question).toBeVisible();
  return question;
}

/* The drawer closes on a link; the cast row opens it again without a reload. */
async function reopenDrawer(page: Page): Promise<void> {
  await page.getByTestId('cast-row-marcus').getByText(NAME, { exact: true }).first().click();
  await expect(drawerOf(page)).toBeVisible();
}

test.describe('a linked character takes the linked voice', () => {
  test('a hand link shows the new voice as the linked one, also after a reload', async ({
    page,
  }) => {
    await linkByHand(page);
    await reopenDrawer(page);
    await expectVoice(page, LINKED_VOICE);

    await page.reload();
    await waitForRouteReady(page);
    await expectVoice(page, LINKED_VOICE);
  });

  test('a preset pick asks first; Cancel keeps the voice, "Only this book" takes the pick', async ({
    page,
  }) => {
    await linkByHand(page);
    await reopenDrawer(page);
    await expectVoice(page, LINKED_VOICE);

    const first = await pickVoice(page, PICKED_VOICE);
    await first.getByRole('button', { name: 'Cancel' }).click();
    await expect(first).toBeHidden();
    await expectVoice(page, LINKED_VOICE);

    const second = await pickVoice(page, PICKED_VOICE);
    await second.getByRole('radio', { name: /Only this book/ }).check();
    await second.getByRole('button', { name: 'Change voice' }).click();
    await expect(second).toBeHidden();
    await expectVoice(page, PICKED_VOICE);

    await page.reload();
    await waitForRouteReady(page);
    await expectVoice(page, PICKED_VOICE);
  });
});

test.describe('the pick question on a phone', () => {
  /* A touch screen: the 44 px minimum applies to a coarse pointer. */
  test.use({ hasTouch: true, isMobile: true });

  test('both choices and the buttons can be reached and are at least 44 px high', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await linkByHand(page);
    /* The cast is a stack of cards here, so the drawer opens from the address. */
    await openDrawer(page);
    await expectVoice(page, LINKED_VOICE);

    const question = await pickVoice(page, PICKED_VOICE);
    /* Wider letters stand in for longer text and for another platform's fonts: the title
       does not wrap, and must be cut short without widening the dialog. */
    await page.addStyleTag({
      content: '[data-testid="pick-question-dialog"] { letter-spacing: 0.1em; }',
    });
    const choices = [/All books in the series/, /Only this book/].map((name) =>
      question.locator('label').filter({ hasText: name }),
    );
    const buttons = ['Close', 'Cancel', 'Change voice'].map((name) =>
      question.getByRole('button', { name, exact: true }),
    );
    for (const control of [...choices, ...buttons]) {
      await control.scrollIntoViewIfNeeded();
      await expect(control).toBeInViewport({ ratio: 1 });
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }

    await choices[1].click();
    await buttons[2].click();
    await expect(question).toBeHidden();
    await expectVoice(page, PICKED_VOICE);
  });
});
