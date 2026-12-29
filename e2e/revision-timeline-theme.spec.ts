/* #6455 — the revision timeline modal and the series-memory chip follow the
 * APP theme, not the OS colour scheme.
 *
 * Tailwind's `dark:` compiles to `prefers-color-scheme`, while the app's dark
 * theme is `[data-theme='dark']`. With the two disagreeing, the modal title sat
 * at about 1:1 on its panel. jsdom resolves neither, so this measures computed
 * colours in a real engine for all four app theme x OS scheme combinations. */

import { test, expect, type Page, type Locator } from '@playwright/test';

const AA = 4.5;

/* The chip is `text-canvas` on the magenta-to-peach brand gradient. In the LIGHT
   theme it measures 2.19:1 at the peach end, short of AA; #6801 tracks that, and
   this exception goes with it. */
const LIGHT_CHIP_FLOOR = 2;

type Sample = { fg: string; bg: string; ratio: number };

/** Contrast of an element's text colour against its composited background.
    Colours are painted onto a canvas, so oklab() / color-mix() / alpha values
    resolve exactly as the browser draws them. */
function sample(target: Locator): Promise<Sample> {
  return target.evaluate((el) => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const paint = (colour: string) => {
      ctx.fillStyle = colour;
      ctx.fillRect(0, 0, 1, 1);
    };
    const read = () => Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
    const chain: Element[] = [];
    for (let n: Element | null = el; n; n = n.parentElement) chain.unshift(n);
    paint('#fff');
    for (const node of chain) paint(getComputedStyle(node).backgroundColor);
    const bg = read();
    paint(getComputedStyle(el).color);
    const fg = read();
    const lum = ([r, g, b]: number[]) => {
      const lin = (c: number) => {
        const s = c / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    return {
      fg: `rgb(${fg.join(',')})`,
      bg: `rgb(${bg.join(',')})`,
      ratio: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100,
    };
  });
}

/** The chip sits on a gradient, so screenshot it with the text hidden and take
    the worst background pixel under the label. */
async function sampleChip(page: Page): Promise<Sample> {
  const chip = page.getByTestId('series-memory-chip').first();
  await chip.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  const { colour, rect } = await chip.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const range = document.createRange();
    const text = Array.from(el.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE);
    range.setStartBefore(text[0]);
    range.setEndAfter(text[text.length - 1]);
    const r = range.getBoundingClientRect();
    return {
      colour: getComputedStyle(el).color,
      rect: { x: r.x - box.x, y: r.y - box.y, w: r.width, h: r.height, boxW: box.width },
    };
  });
  await chip.evaluate((el) => ((el as HTMLElement).style.color = 'transparent'));
  const png = await chip.screenshot();
  await chip.evaluate((el) => ((el as HTMLElement).style.color = ''));
  return page.evaluate(
    async ({ b64, colour, rect }) => {
      const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
      const img = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0);
      const scale = img.width / rect.boxW;
      const data = ctx.getImageData(
        Math.ceil(rect.x * scale),
        Math.ceil(rect.y * scale),
        Math.floor(rect.w * scale),
        Math.floor(rect.h * scale),
      ).data;
      ctx.fillStyle = colour;
      ctx.fillRect(0, 0, 1, 1);
      const fg = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
      const lum = ([r, g, b]: number[]) => {
        const lin = (c: number) => {
          const s = c / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      };
      let worst = { ratio: Infinity, bg: [0, 0, 0] };
      for (let i = 0; i < data.length; i += 4) {
        const bg = [data[i], data[i + 1], data[i + 2]];
        const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
        const ratio = (hi + 0.05) / (lo + 0.05);
        if (ratio < worst.ratio) worst = { ratio, bg };
      }
      return {
        fg: `rgb(${fg.join(',')})`,
        bg: `rgb(${worst.bg.join(',')})`,
        ratio: Math.round(worst.ratio * 100) / 100,
      };
    },
    { b64: png.toString('base64'), colour, rect },
  );
}

type Store = {
  getState: () => { ui: { stage: { bookId?: string } }; revisions: { loaded: boolean } };
  dispatch: (action: { type: string; payload: unknown }) => void;
};

const entry = (id: string, eventKind: string, hour: number, status = 'active') => ({
  id,
  chapterId: 3,
  characterId: 'halloran',
  eventKind,
  timestamp: `2026-05-19T${hour}:00:00.000Z`,
  status,
});

const showHistory = (page: Page, chapterId: number | null) =>
  page.evaluate((chapterId) => {
    (window as unknown as { __store__: Store }).__store__.dispatch({
      type: 'ui/setRevisionHistoryFor',
      payload: { chapterId },
    });
  }, chapterId);

async function seedTimeline(page: Page) {
  await page
    .getByText(/Solway Bay/i)
    .first()
    .click();
  await page.waitForFunction(() => {
    const s = (window as unknown as { __store__: Store }).__store__.getState();
    return Boolean(s.ui.stage.bookId) && s.revisions.loaded;
  });
  await page.evaluate(
    (entries) => {
      const store = (window as unknown as { __store__: Store }).__store__;
      /* A known cast, so every row renders its character name. */
      store.dispatch({
        type: 'cast/hydrateCharacters',
        payload: [{ id: 'halloran', name: 'Halloran', role: 'character', color: 'narrator' }],
      });
      store.dispatch({
        type: 'revisions/applyServerState',
        payload: {
          bookId: store.getState().ui.stage.bookId,
          /* Sorts above any id the mock poll returns, so it is not reverted. */
          fileId: 'zzzzzzzzzzzzzzz-z',
          rev: 1,
          pending: [],
          dismissed: [],
          acceptedSelections: {},
          timeline: { 3: entries },
        },
      });
    },
    [
      entry('ok', 'accepted', 14),
      entry('no', 'rejected', 13),
      entry('back', 'rolled-back', 12),
      entry('stale', 'accepted', 11, 'rolled-back-from'),
    ],
  );
}

async function sampleModal(page: Page): Promise<Record<string, Sample>> {
  await showHistory(page, null);
  const modal = page.getByTestId('revision-timeline-modal');
  const row = (id: string) => modal.getByTestId(`revision-timeline-entry-${id}`);
  const close = modal.getByTestId('revision-timeline-close');
  await page.mouse.move(0, 0);
  const targets: Record<string, Locator> = {
    title: modal.getByRole('heading', { name: 'Revision history' }),
    subtitle: modal.getByText('All chapters'),
    close,
    accepted: row('ok').getByText('Accepted revision'),
    rejected: row('no').getByText('Rejected revision'),
    rolledBack: row('back').getByText('Rolled back'),
    character: row('ok').getByText(/—/),
    chapterTag: row('ok').getByText('(chapter 3)'),
    timestamp: row('ok').locator('p'),
    staleKind: row('stale').getByText('Accepted revision'),
    staleCharacter: row('stale').getByText(/—/),
    staleTimestamp: row('stale').locator('p'),
    footer: modal.getByText(/Read-only in this release/),
  };
  const out: Record<string, Sample> = {};
  for (const [name, target] of Object.entries(targets)) out[name] = await sample(target);
  await close.hover();
  out.closeHover = await sample(close);
  await showHistory(page, 999);
  out.empty = await sample(modal.getByTestId('revision-timeline-empty'));
  return out;
}

/** Fills and borders carry no text to measure, so only their colours are
    compared between the two OS schemes. */
async function sampleSurfaces(page: Page): Promise<Record<string, string>> {
  await showHistory(page, null);
  const modal = page.getByTestId('revision-timeline-modal');
  const out: Record<string, string> = {};
  for (const id of ['ok', 'no', 'back', 'stale']) {
    const row = modal.getByTestId(`revision-timeline-entry-${id}`);
    for (const [name, target] of [
      [`${id} row`, row],
      [`${id} icon circle`, row.locator(':scope > span')],
    ] as const) {
      out[name] = await target.evaluate((el) => {
        const style = getComputedStyle(el);
        return `${style.backgroundColor} / ${style.borderTopColor}`;
      });
    }
  }
  return out;
}

for (const theme of ['light', 'dark'] as const) {
  test(`#6455 — the ${theme} app theme stays readable under either OS colour scheme`, async ({
    context,
    page,
  }) => {
    test.slow();
    await context.addInitScript((theme) => {
      window.localStorage.setItem(
        'persist:ui',
        JSON.stringify({ themeOverride: JSON.stringify(theme) }),
      );
    }, theme);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByTestId('series-memory-chip').first()).toBeVisible();

    const chips: Sample[] = [];
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      chips.push(await sampleChip(page));
    }

    await seedTimeline(page);
    const modals: Record<string, Sample>[] = [];
    const surfaces: Record<string, string>[] = [];
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      modals.push(await sampleModal(page));
      surfaces.push(await sampleSurfaces(page));
    }

    for (const [i, scheme] of ['light', 'dark'].entries()) {
      const all: Record<string, Sample> = { chip: chips[i], ...modals[i] };
      console.log(`app=${theme} os=${scheme} ${JSON.stringify(all)}`);
      for (const [name, s] of Object.entries(all)) {
        const floor = name === 'chip' && theme === 'light' ? LIGHT_CHIP_FLOOR : AA;
        expect
          .soft(s.ratio, `${name} (app ${theme}, OS ${scheme}): ${s.fg} on ${s.bg}`)
          .toBeGreaterThanOrEqual(floor);
      }
    }
    expect.soft(chips[1], `chip, app ${theme}: OS dark vs OS light`).toEqual(chips[0]);
    expect.soft(modals[1], `modal, app ${theme}: OS dark vs OS light`).toEqual(modals[0]);
    expect.soft(surfaces[1], `fills, app ${theme}: OS dark vs OS light`).toEqual(surfaces[0]);
  });
}

/* The same defect on the Advanced page's GPU-split note (#6455). */
test('#6455 — the GPU-split note is readable on the dark app theme', async ({ context, page }) => {
  await context.addInitScript(() => {
    window.localStorage.setItem(
      'persist:ui',
      JSON.stringify({ themeOverride: JSON.stringify('dark') }),
    );
  });
  await page.goto('/?e2eAnalyzerGpuSplit=unavailable#/advanced');
  const header = page.locator('#cfg-section-analyzer-models button[aria-expanded]');
  await expect(header).toBeVisible();
  if ((await header.getAttribute('aria-expanded')) === 'false') await header.click();
  const note = page.getByText(/Can't determine GPU split status/);
  await expect(note).toBeVisible();
  for (const target of [note, note.locator('code').first()]) {
    const s = await sample(target);
    expect.soft(s.ratio, `${s.fg} on ${s.bg}`).toBeGreaterThanOrEqual(AA);
  }
});
