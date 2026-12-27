/**
 * Mini-player scrubber row: pins the owner's acceptance for #5804 by MEASURING
 * what is on screen, not by reading class names.
 *
 * At 320, 390, 640, 768, 834, 1024, 1100 and 1200 px every control, the
 * scrubber (every bar and every amber issue mark, inside the column and inside
 * the viewport) and both time labels must be visible, inside the viewport,
 * reachable and overlap nothing. At 1280 px the bar stays the single row it is
 * today. jsdom has no layout engine, so this can only be proven in a real
 * browser. `mini-player-waveform.spec.ts` only asserts `width > 0` per bar,
 * which is what let the overflow pass; it is left untouched.
 *
 * Failure messages name the width and the element, so a regression says what
 * overflowed.
 */
import { test, expect, type Page } from '@playwright/test';
import { initialCharacters } from '../../src/data/characters';

const WIDTHS = [320, 390, 640, 768, 834, 1024, 1100, 1200] as const;
const TOL = 0.5;

async function openPlayer(page: Page, width: number, height = 900): Promise<void> {
  await page.addInitScript(() => {
    (HTMLMediaElement.prototype as { play: () => Promise<void> }).play = () => Promise.resolve();
  });
  await page.setViewportSize({ width, height });
  await page.goto('/#/books/sb/generate');
  await expect(page.getByText(/^CH 01$/)).toBeVisible({ timeout: 10_000 });
  await page
    .getByRole('button', { name: /^Preview$/ })
    .first()
    .click();
  // Only renders once the mock chapter audio has issues, so amber bars exist too.
  await expect(page.getByTestId('mini-player-next-issue')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('mini-player-scrubber')).toBeVisible();
}

interface Box {
  name: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface Measurement {
  scrollWidth: number;
  innerWidth: number;
  boxes: Box[];
  scrubber: Box;
  play: Box;
  close: Box;
  elapsedText: string;
  durationText: string;
  barTotal: number;
  barsInside: number;
  amberTotal: number;
  amberInside: number;
  barsZeroWidth: number;
  clippingAncestors: string[];
  unreachable: string[];
  overlaps: string[];
}

async function measure(page: Page): Promise<Measurement> {
  return page.evaluate(() => {
    const TOL_ = 0.5;
    const scrubberEl = document.querySelector<HTMLElement>('[data-testid="mini-player-scrubber"]')!;
    const root = scrubberEl.closest<HTMLElement>('.fixed')!;
    const box = (name: string, el: Element): Box => {
      const r = el.getBoundingClientRect();
      return { name, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    };
    const label = (el: Element, i: number): string =>
      el.getAttribute('data-testid') ?? el.getAttribute('aria-label') ?? `button#${i}`;

    const buttons = Array.from(root.querySelectorAll<HTMLElement>('button')).filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const elapsed = root.querySelector<HTMLElement>('[data-testid="mini-player-elapsed"]')!;
    const duration = root.querySelector<HTMLElement>('[data-testid="mini-player-duration"]')!;
    const play = Array.from(buttons).find((b) => /^(Play|Pause)$/.test(b.getAttribute('aria-label') ?? ''))!;
    const close = root.querySelector<HTMLElement>('[data-testid="mini-player-close"]')!;

    const items: Array<{ name: string; el: Element }> = [
      ...buttons.map((b, i) => ({ name: label(b, i), el: b as Element })),
      { name: 'scrubber', el: scrubberEl },
      { name: 'elapsed', el: elapsed },
      { name: 'duration', el: duration },
    ];
    const boxes = items.map((it) => box(it.name, it.el));

    const overlaps: string[] = [];
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i]!;
        const b = items[j]!;
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const ra = a.el.getBoundingClientRect();
        const rb = b.el.getBoundingClientRect();
        const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
        const oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
        if (ox > 1 && oy > 1) overlaps.push(`${a.name} x ${b.name} (${ox.toFixed(1)}x${oy.toFixed(1)}px)`);
      }
    }

    const unreachable: string[] = [];
    for (const it of items) {
      if (it.name === 'elapsed' || it.name === 'duration') continue;
      const r = it.el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!hit || !(hit === it.el || it.el.contains(hit))) unreachable.push(it.name);
    }

    const sr = scrubberEl.getBoundingClientRect();
    const inside = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.left >= sr.left - TOL_ &&
        r.right <= sr.right + TOL_ &&
        r.left >= -TOL_ &&
        r.right <= window.innerWidth + TOL_
      );
    };
    // The owner rejected "clip the bars": nothing between the scrubber and the
    // bar root may clip its content (overflow other than visible).
    const clippingAncestors: string[] = [];
    for (let el: HTMLElement | null = scrubberEl.parentElement; el && el !== root; el = el.parentElement) {
      const cs = getComputedStyle(el);
      if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
        clippingAncestors.push(`${el.tagName.toLowerCase()}.${el.className}`);
      }
    }
    const bars = Array.from(scrubberEl.querySelectorAll('span.flex-1'));
    const amber = Array.from(scrubberEl.querySelectorAll('.bg-amber-400'));

    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      boxes,
      scrubber: box('scrubber', scrubberEl),
      play: box('play', play),
      close: box('close', close),
      elapsedText: (elapsed.textContent ?? '').trim(),
      durationText: (duration.textContent ?? '').trim(),
      barTotal: bars.length,
      barsInside: bars.filter(inside).length,
      amberTotal: amber.length,
      amberInside: amber.filter(inside).length,
      clippingAncestors,
      barsZeroWidth: bars.filter((b) => b.getBoundingClientRect().width <= 0).length,
      unreachable,
      overlaps,
    };
  });
}

function assertLayout(m: Measurement, width: number): void {
  expect(m.scrollWidth, `${width}px: page scrollWidth must not exceed the viewport`).toBeLessThanOrEqual(
    m.innerWidth,
  );
  for (const b of m.boxes) {
    expect(b.left, `${width}px: ${b.name} left edge inside the viewport`).toBeGreaterThanOrEqual(-TOL);
    expect(b.right, `${width}px: ${b.name} right edge inside the viewport`).toBeLessThanOrEqual(
      m.innerWidth + TOL,
    );
  }
  expect(m.barTotal, `${width}px: scrubber has bars`).toBeGreaterThan(0);
  expect(m.barsZeroWidth, `${width}px: bars with zero width`).toBe(0);
  expect(m.barsInside, `${width}px: bars inside the scrubber column and viewport`).toBe(m.barTotal);
  expect(m.clippingAncestors, `${width}px: an ancestor of the scrubber clips its bars (overflow is not visible)`).toEqual([]);
  expect(m.amberTotal, `${width}px: at least one amber issue bar`).toBeGreaterThan(0);
  expect(m.amberInside, `${width}px: amber bars inside the scrubber column and viewport`).toBe(
    m.amberTotal,
  );
  expect(m.elapsedText, `${width}px: elapsed label text`).not.toBe('');
  expect(m.durationText, `${width}px: duration label text`).not.toBe('');
  expect(m.overlaps, `${width}px: overlapping elements`).toEqual([]);
  expect(m.unreachable, `${width}px: elements covered by something else at their centre`).toEqual([]);
}

async function assertScrub(page: Page, width: number): Promise<void> {
  const scrubber = page.getByTestId('mini-player-scrubber');
  const box = (await scrubber.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.75, box.y + box.height / 2);
  await expect(
    page.getByTestId('mini-player-elapsed'),
    `${width}px: clicking the scrubber at 75% moves the elapsed label`,
  ).not.toHaveText('0:00');
}

for (const width of WIDTHS) {
  test(`mini-player scrubber row at ${width}px: nothing clipped, overlapping or unreachable`, async ({
    page,
  }) => {
    test.setTimeout(45_000);
    await openPlayer(page, width);
    const m = await measure(page);
    assertLayout(m, width);
    // Below 1280 the scrubber sits on its own row under the transport controls.
    expect(
      m.scrubber.top,
      `${width}px: scrubber top (${m.scrubber.top}) must be at or below the play button bottom (${m.play.bottom})`,
    ).toBeGreaterThanOrEqual(m.play.bottom - TOL);
    if (width <= 390) {
      expect(m.close.right, `${width}px: close button inside the viewport`).toBeLessThanOrEqual(
        m.innerWidth + TOL,
      );
      expect(m.close.top, `${width}px: close button on the first row, above the scrubber`).toBeLessThan(
        m.scrubber.top,
      );
    }
    await assertScrub(page, width);
  });
}

test('mini-player scrubber row at 1280px: still the single row of today', async ({ page }) => {
  test.setTimeout(45_000);
  await openPlayer(page, 1280);
  const m = await measure(page);
  assertLayout(m, 1280);
  const centre = (m.scrubber.top + m.scrubber.bottom) / 2;
  expect(
    centre,
    `1280px: scrubber vertical centre (${centre}) inside the play button span (${m.play.top}-${m.play.bottom})`,
  ).toBeGreaterThanOrEqual(m.play.top - TOL);
  expect(centre).toBeLessThanOrEqual(m.play.bottom + TOL);
  await assertScrub(page, 1280);
});

/* #5804 review pass 2 — arming "End of chapter" used to widen the right-hand
   column by the "End of ch" label and squeeze the duration label into the speed
   pill (4.7 px with a mouse, 0.7 px with touch). The armed pill is an icon now, so
   the single row must stay overlap-free and every control hit-testable. */
for (const touch of [false, true]) {
  test.describe(`End of chapter armed at 1280px (${touch ? 'coarse' : 'fine'} pointer)`, () => {
    test.use({ hasTouch: touch, isMobile: touch });

    test('duration label clears the speed pill and every bar control is reachable', async ({ page }) => {
      test.setTimeout(45_000);
      await openPlayer(page, 1280);
      await page.getByTestId('mini-player-sleep-toggle').click();
      await page.getByTestId('mini-player-sleep-option-end-of-chapter').click();
      await expect(page.getByTestId('mini-player-sleep-pill')).toBeVisible();
      const m = await measure(page);
      assertLayout(m, 1280);
      const duration = m.boxes.find((b) => b.name === 'duration')!;
      const speed = m.boxes.find((b) => b.name === 'mini-player-speed-toggle')!;
      expect(
        speed.left - duration.right,
        `1280px armed: duration label (right=${duration.right}) must end before the speed pill (left=${speed.left})`,
      ).toBeGreaterThanOrEqual(0);
    });
  });
}

test.describe('phone widths with a coarse pointer', () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const width of [320, 390]) {
    test(`mini-player close button is a 44px touch target at ${width}px`, async ({ page }) => {
      test.setTimeout(45_000);
      await openPlayer(page, width);
      const coarse = await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
      expect(coarse, `${width}px: pointer must be coarse for the 44px floor to apply`).toBe(true);
      const m = await measure(page);
      assertLayout(m, width);
      const w = m.close.right - m.close.left;
      const h = m.close.bottom - m.close.top;
      expect(w, `${width}px: close button width on a coarse pointer`).toBeGreaterThanOrEqual(44);
      expect(h, `${width}px: close button height on a coarse pointer`).toBeGreaterThanOrEqual(44);
      expect(m.close.top, `${width}px: close button on the first row`).toBeLessThan(m.scrubber.top);
    });
  }
});

/* #5804 review — on a phone the speed wrapper is a grid item; it must shrink to
   its pill so the right-0 menu opens under the pill, not at the column's edge. */
test.describe('speed menu opens under its pill on phones', () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const width of [320, 390]) {
    test(`speed menu overlaps its pill and stays in the viewport at ${width}px`, async ({ page }) => {
      test.setTimeout(45_000);
      await openPlayer(page, width);
      await page.getByTestId('mini-player-speed-toggle').click();
      const menu = page.getByTestId('mini-player-speed-menu');
      await expect(menu).toBeVisible();
      const pill = (await page.getByTestId('mini-player-speed-toggle').boundingBox())!;
      const m = (await menu.boundingBox())!;
      const overlapX = Math.min(pill.x + pill.width, m.x + m.width) - Math.max(pill.x, m.x);
      expect(overlapX, `${width}px: speed menu (x=${m.x}-${m.x + m.width}) overlaps its pill (x=${pill.x}-${pill.x + pill.width})`).toBeGreaterThan(0);
      expect(m.x, `${width}px: speed menu left edge inside the viewport`).toBeGreaterThanOrEqual(-TOL);
      expect(m.x + m.width, `${width}px: speed menu right edge inside the viewport`).toBeLessThanOrEqual(
        width + TOL,
      );
    });
  }
});

/* #5804 review — the app's bottom reserve, the toast stack and the manuscript
   bulk-reassign bar must follow the bar's real height (--mini-player-h), not
   the old one-row 69 px: at 390 px the bar is three rows, at 768 px two. */
test.describe('everything anchored to the bar clears its top edge', () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const width of [390, 768]) {
    test(`toast, footer and reassign bar end above the player at ${width}px`, async ({ page }) => {
      test.setTimeout(60_000);
      const consoleErrors: string[] = [];
      page.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(m.text());
      });
      await openPlayer(page, width);
      const barTop = () =>
        page.evaluate(
          () =>
            document
              .querySelector('[data-testid="mini-player-scrubber"]')!
              .closest<HTMLElement>('.fixed')!
              .getBoundingClientRect().top,
        );

      // A toast must not cover the bar's controls.
      await page.evaluate(() => {
        const store = (window as unknown as { __store__: { dispatch: (a: unknown) => void } })
          .__store__;
        store.dispatch({
          type: 'notifications/pushToast',
          // A raw action skips pushToast's `prepare`, which is what mints `id` and
          // `createdAt` — without them ToastStack renders an undefined React key.
          payload: {
            id: 'probe-5804-id',
            createdAt: Date.now(),
            kind: 'info',
            message: 'Layout probe toast',
            dedupeKey: 'probe-5804',
          },
        });
      });
      const toast = page.getByText('Layout probe toast');
      await expect(toast).toBeVisible();
      const toastBottom = await page.evaluate(
        () => document.querySelector('.z-60')!.getBoundingClientRect().bottom,
      );
      expect(toastBottom, `${width}px: toast bottom must be above the player top`).toBeLessThanOrEqual(
        (await barTop()) + TOL,
      );
      const covered = await page.evaluate(() => {
        const bar = document
          .querySelector('[data-testid="mini-player-scrubber"]')!
          .closest<HTMLElement>('.fixed')!;
        return Array.from(bar.querySelectorAll<HTMLElement>('button'))
          .filter((b) => b.getBoundingClientRect().width > 0)
          .filter((b) => {
            const r = b.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return !(hit === b || b.contains(hit));
          })
          .map((b) => b.getAttribute('data-testid') ?? b.getAttribute('aria-label'));
      });
      expect(covered, `${width}px: controls covered while a toast is up`).toEqual([]);

      // The build footer at full scroll must end above the player.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const footerBottom = await page.evaluate(
        () => document.querySelector('footer')!.getBoundingClientRect().bottom,
      );
      expect(footerBottom, `${width}px: footer bottom must be above the player top`).toBeLessThanOrEqual(
        (await barTop()) + TOL,
      );

      // The manuscript bulk-reassign bar must not sit under the player.
      await page.evaluate(() => {
        window.location.hash = '#/books/sb/manuscript?chapter=3';
      });
      await page.getByRole('button', { name: 'Select lines' }).click();
      await page.getByRole('checkbox', { name: /^Select line/ }).first().check();
      const reassign = page.getByRole('button', { name: /^Reassign 1 selected/ });
      await expect(reassign).toBeVisible();
      const reassignBottom = await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) =>
          /^Reassign 1 selected/.test(b.textContent ?? ''),
        )!;
        return btn.parentElement!.getBoundingClientRect().bottom;
      });
      expect(
        reassignBottom,
        `${width}px: reassign bar bottom must be above the player top`,
      ).toBeLessThanOrEqual((await barTop()) + TOL);

      // The probe toast must be a realistic one: no React key warning from the stack.
      expect(
        consoleErrors.filter((e) => e.includes('unique "key" prop')),
        `${width}px: toast stack logged a React key warning`,
      ).toEqual([]);
    });
  }
});

/* #5804 review pass 2 — the cast view's floating selection pill (Compare /
   Clear) is anchored to the viewport bottom too: it must end above the bar and
   its buttons must hit-test as themselves at every width, with a mouse (1280,
   where the bar is one row) as well as touch. The `sb` mock has no characters,
   so the roster is seeded from the design fixtures. */
test.describe('cast selection pill clears the player', () => {
  for (const width of [390, 768, 1280]) {
    test(`Compare and Clear end above the player and are reachable at ${width}px`, async ({
      page,
    }) => {
      test.setTimeout(60_000);
      await openPlayer(page, width);
      await page.evaluate(() => {
        window.location.hash = '#/books/sb/cast';
      });
      await expect(page.getByText('Your cast')).toBeVisible();
      await page.evaluate((characters) => {
        const store = (window as unknown as { __store__: { dispatch: (a: unknown) => void } })
          .__store__;
        store.dispatch({ type: 'cast/hydrateCharacters', payload: characters });
      }, initialCharacters);
      // Phones render stacked cards with a Select button; wider screens the table.
      const cardSelect = page.getByRole('button', { name: 'Select Narrator' });
      if (await cardSelect.isVisible()) {
        await cardSelect.click();
      } else {
        await page
          .locator('div[class*="grid-cols-[40px"]:visible', { hasText: 'Narrator' })
          .first()
          .locator('> span')
          .first()
          .click();
      }
      const compare = page.getByRole('button', { name: /^Compare$/ });
      const clear = page.getByRole('button', { name: /Clear selection/ });
      await expect(compare).toBeVisible();
      const m = await page.evaluate(() => {
        const barTop = document
          .querySelector('[data-testid="mini-player-scrubber"]')!
          .closest<HTMLElement>('.fixed')!
          .getBoundingClientRect().top;
        const out: Record<string, { bottom: number; hit: boolean }> = {};
        for (const [name, el] of [
          ['Compare', Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Compare')!],
          ['Clear', document.querySelector('button[aria-label="Clear selection"]')!],
        ] as const) {
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          out[name] = { bottom: r.bottom, hit: hit === el || el.contains(hit) };
        }
        return { barTop, out };
      });
      await expect(clear).toBeVisible();
      for (const name of ['Compare', 'Clear']) {
        expect(
          m.out[name]!.bottom,
          `${width}px: ${name} bottom must be above the player top (${m.barTop})`,
        ).toBeLessThanOrEqual(m.barTop + TOL);
        expect(m.out[name]!.hit, `${width}px: ${name} centre is covered by something else`).toBe(true);
      }
    });
  }
});

/* #5804 review — CLAUDE.md's touch-target rule: every bar control is at least
   44x44 on a coarse pointer, at every acceptance width (the bar's own controls
   were 25-41 px: speed pill, previous issue, add marker, sleep timer, volume). */
test.describe('every bar control is a 44px touch target on a coarse pointer', () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const width of [...WIDTHS, 1280]) {
    test(`all visible bar buttons are >= 44x44 at ${width}px`, async ({ page }) => {
      test.setTimeout(45_000);
      await openPlayer(page, width);
      const coarse = await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
      expect(coarse, `${width}px: pointer must be coarse for the 44px floor to apply`).toBe(true);
      // Open the marker form too so its Save / Cancel buttons are measured.
      await page.keyboard.press('m');
      await expect(page.getByTestId('mini-player-marker-form')).toBeVisible();
      const small = await page.evaluate(() => {
        const root = document
          .querySelector('[data-testid="mini-player-scrubber"]')!
          .closest<HTMLElement>('.fixed')!;
        return Array.from(root.querySelectorAll<HTMLElement>('button'))
          .map((b, i) => ({ b, i, r: b.getBoundingClientRect() }))
          .filter(({ r }) => r.width > 0 && r.height > 0)
          .filter(({ r }) => r.width < 44 - 0.5 || r.height < 44 - 0.5)
          .map(
            ({ b, i, r }) =>
              `${b.getAttribute('data-testid') ?? b.getAttribute('aria-label') ?? `button#${i}`} ${r.width.toFixed(0)}x${r.height.toFixed(0)}`,
          );
      });
      expect(small, `${width}px: bar controls under 44x44 on a coarse pointer`).toEqual([]);
      // The size check alone passed with Save / Cancel sitting past the edge.
      const outside = await page.evaluate(() => {
        const root = document
          .querySelector('[data-testid="mini-player-scrubber"]')!
          .closest<HTMLElement>('.fixed')!;
        return Array.from(root.querySelectorAll<HTMLElement>('button'))
          .map((b, i) => ({ b, i, r: b.getBoundingClientRect() }))
          .filter(({ r }) => r.width > 0 && r.height > 0)
          .filter(
            ({ r }) =>
              r.left < -0.5 ||
              r.right > window.innerWidth + 0.5 ||
              r.top < -0.5 ||
              r.bottom > window.innerHeight + 0.5,
          )
          .map(
            ({ b, i, r }) =>
              `${b.getAttribute('data-testid') ?? b.getAttribute('aria-label') ?? `button#${i}`} x=${r.left.toFixed(0)}-${r.right.toFixed(0)}`,
          );
      });
      expect(outside, `${width}px: bar controls outside the viewport`).toEqual([]);
    });
  }
});

/* #5804 review pass 2 — the marker form is a flex row that used to run off the
   right edge below 640 px (Cancel past 390, Save and Cancel past 320). It wraps
   there now: the input, Save and Cancel must sit inside the viewport and
   hit-test as themselves, with a mouse and with touch. */
for (const touch of [false, true]) {
  test.describe(`marker form fits the viewport (${touch ? 'coarse' : 'fine'} pointer)`, () => {
    test.use({ hasTouch: touch, isMobile: touch });

    for (const width of [320, 390]) {
      test(`input, Save and Cancel are inside the viewport and reachable at ${width}px`, async ({
        page,
      }) => {
        test.setTimeout(45_000);
        await openPlayer(page, width);
        await page.keyboard.press('m');
        await expect(page.getByTestId('mini-player-marker-form')).toBeVisible();
        const bad = await page.evaluate(() => {
          const out: string[] = [];
          for (const id of ['input', 'save', 'cancel']) {
            const el = document.querySelector<HTMLElement>(`[data-testid="mini-player-marker-${id}"]`)!;
            const r = el.getBoundingClientRect();
            if (r.left < -0.5 || r.right > window.innerWidth + 0.5 || r.bottom > window.innerHeight + 0.5) {
              out.push(`${id} x=${r.left.toFixed(0)}-${r.right.toFixed(0)} outside ${window.innerWidth}`);
              continue;
            }
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!(hit === el || el.contains(hit))) out.push(`${id} not reachable`);
          }
          return out;
        });
        expect(bad, `${width}px: marker form controls`).toEqual([]);
      });
    }
  });
}

/* #5804 review pass 2 — the 44 px controls widen the right-hand group on a coarse
   pointer; at tablet widths that must not squeeze the chapter title and the
   status / error line under it down to one character ("C...", "A..."). */
test.describe('chapter title and status line stay readable on a coarse pointer', () => {
  test.use({ hasTouch: true, isMobile: true });

  /* #5804 review pass 3 — an armed sleep timer adds a pill to the right-hand group. */
  const TIMER_STATES = [
    { name: 'no timer', option: null },
    { name: 'end of chapter armed', option: 'end-of-chapter' },
    { name: '60-minute countdown armed', option: '60' },
  ] as const;

  for (const width of [768, 820, 834]) {
    for (const timer of TIMER_STATES) {
    test(`title and status line are at least 72px wide at ${width}px, ${timer.name}`, async ({ page }) => {
      test.setTimeout(45_000);
      await openPlayer(page, width);
      if (timer.option) {
        await page.getByTestId('mini-player-sleep-toggle').click();
        await page.getByTestId(`mini-player-sleep-option-${timer.option}`).click();
        await expect(page.getByTestId('mini-player-sleep-pill')).toBeVisible();
      }
      const coarse = await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
      expect(coarse, `${width}px: pointer must be coarse`).toBe(true);
      const w = await page.evaluate(() => {
        const root = document
          .querySelector('[data-testid="mini-player-scrubber"]')!
          .closest<HTMLElement>('.fixed')!;
        const title = Array.from(root.querySelectorAll<HTMLElement>('p')).find((p) =>
          /^CH \d+ ·/.test(p.textContent ?? ''),
        )!;
        const status = title.nextElementSibling as HTMLElement;
        return { title: title.getBoundingClientRect().width, status: status.getBoundingClientRect().width };
      });
      expect(w.title, `${width}px: chapter title width`).toBeGreaterThanOrEqual(72);
      expect(w.status, `${width}px: status / error line width`).toBeGreaterThanOrEqual(72);
    });
    }
  }
});

/* The 44 px floor is touch-only: with a mouse the controls keep their compact size. */
test('mini-player speed pill stays compact with a fine pointer at 1024px', async ({ page }, info) => {
  test.skip(info.project.name !== 'chromium', 'fine pointer only in the desktop project');
  test.setTimeout(45_000);
  await openPlayer(page, 1024);
  const r = (await page.getByTestId('mini-player-speed-toggle').boundingBox())!;
  expect(r.height, 'speed pill height with a mouse').toBeLessThan(44);
});

/* #5804 review — the popover items are touch targets too: on a coarse pointer
   every item of every opened popover is >= 44 px tall, fully inside the
   viewport (the menus open upward from the bar, so the top edge is the risk) and
   hit-testable. The sleep and volume menus only exist from md up. */
test.describe('popover items are 44px touch targets on a coarse pointer', () => {
  test.use({ hasTouch: true, isMobile: true });

  const menus = [
    { name: 'speed', toggle: 'mini-player-speed-toggle', menu: 'mini-player-speed-menu', minWidth: 0 },
    { name: 'sleep', toggle: 'mini-player-sleep-toggle', menu: 'mini-player-sleep-menu', minWidth: 768 },
    { name: 'volume', toggle: 'mini-player-volume-toggle', menu: 'mini-player-volume-menu', minWidth: 768 },
  ];

  for (const width of [...WIDTHS, 1280]) {
    test(`speed, sleep and volume menu items are >= 44px tall and reachable at ${width}px`, async ({ page }) => {
      test.setTimeout(60_000);
      await openPlayer(page, width);
      const coarse = await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
      expect(coarse, `${width}px: pointer must be coarse for the 44px floor to apply`).toBe(true);
      for (const { name, toggle, menu, minWidth } of menus) {
        if (width < minWidth) continue;
        if (name === 'sleep') {
          // Arm a timer so Cancel timer is in the menu too.
          await page.getByTestId(toggle).click();
          await page.getByTestId('mini-player-sleep-option-end-of-chapter').click();
        }
        await page.getByTestId(toggle).click();
        await expect(page.getByTestId(menu)).toBeVisible();
        const bad = await page.evaluate(
          ({ menuId, vw, vh }) => {
            const m = document.querySelector<HTMLElement>(`[data-testid="${menuId}"]`)!;
            const items = Array.from(
              m.querySelectorAll<HTMLElement>('button, input, [role^="menuitem"]'),
            );
            const out: string[] = [];
            const mr = m.getBoundingClientRect();
            if (mr.top < -0.5 || mr.left < -0.5 || mr.right > vw + 0.5 || mr.bottom > vh + 0.5) {
              out.push(`menu box ${mr.left.toFixed(0)},${mr.top.toFixed(0)}-${mr.right.toFixed(0)},${mr.bottom.toFixed(0)} outside ${vw}x${vh}`);
            }
            if (items.length === 0) out.push('no items');
            for (const el of items) {
              const r = el.getBoundingClientRect();
              const id = el.getAttribute('data-testid') ?? el.tagName;
              if (r.height < 44 - 0.5) out.push(`${id} height ${r.height.toFixed(1)}`);
              if (r.top < -0.5 || r.bottom > vh + 0.5) out.push(`${id} outside viewport vertically`);
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              if (!(hit === el || el.contains(hit))) out.push(`${id} not reachable`);
            }
            return out;
          },
          { menuId: menu, vw: width, vh: 900 },
        );
        expect(bad, `${width}px: ${name} menu items`).toEqual([]);
        await page.getByTestId(toggle).click();
      }
    });
  }
});

/* #5804 review pass 2 — at landscape-phone heights the 44 px rows make the
   upward-opening menus taller than the room above the bar. The menus cap their
   height and scroll, so the menu box stays inside the viewport and every item can
   be scrolled into view and hit-tested. */
test.describe('popover menus stay inside a short landscape viewport on a coarse pointer', () => {
  test.use({ hasTouch: true, isMobile: true });

  const sizes = [
    { width: 800, height: 330 },
    { width: 844, height: 320 },
    { width: 740, height: 360 },
  ];
  const menus = [
    { name: 'speed', toggle: 'mini-player-speed-toggle', menu: 'mini-player-speed-menu', minWidth: 0 },
    { name: 'sleep', toggle: 'mini-player-sleep-toggle', menu: 'mini-player-sleep-menu', minWidth: 768 },
  ];

  for (const { width, height } of sizes) {
    test(`speed and sleep menus fit and every item is reachable at ${width}x${height}`, async ({ page }) => {
      test.setTimeout(60_000);
      await openPlayer(page, width, height);
      for (const { name, toggle, menu, minWidth } of menus) {
        if (width < minWidth) continue;
        await page.getByTestId(toggle).click();
        const menuLoc = page.getByTestId(menu);
        await expect(menuLoc).toBeVisible();
        const box = (await menuLoc.boundingBox())!;
        expect(box.y, `${name} menu top at ${width}x${height}`).toBeGreaterThanOrEqual(-0.5);
        expect(box.y + box.height, `${name} menu bottom at ${width}x${height}`).toBeLessThanOrEqual(height + 0.5);
        const items = menuLoc.locator('button, [role^="menuitem"]');
        const count = await items.count();
        expect(count, `${name} items`).toBeGreaterThan(0);
        for (let i = 0; i < count; i++) {
          const item = items.nth(i);
          await item.scrollIntoViewIfNeeded();
          const ok = await item.evaluate((el) => {
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return r.top >= -0.5 && r.bottom <= window.innerHeight + 0.5 && (hit === el || el.contains(hit));
          });
          expect(ok, `${name} item ${i} reachable at ${width}x${height}`).toBe(true);
        }
        await page.getByTestId(toggle).click();
      }
    });
  }
});

/* A mouse keeps the compact menu rows. */
test('mini-player speed menu items stay compact with a fine pointer at 1024px', async ({ page }, info) => {
  test.skip(info.project.name !== 'chromium', 'fine pointer only in the desktop project');
  test.setTimeout(45_000);
  await openPlayer(page, 1024);
  await page.getByTestId('mini-player-speed-toggle').click();
  const r = (await page.getByTestId('mini-player-speed-option-1').boundingBox())!;
  expect(r.height, 'speed option height with a mouse').toBeLessThan(44);
});
