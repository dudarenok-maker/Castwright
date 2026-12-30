/* Contrast as the browser draws it, shared by the colour specs. */

import type { Locator } from '@playwright/test';

export type Sample = { fg: string; bg: string; ratio: number };

/** Contrast of an element's text colour against its composited background.
    Colours are painted onto a canvas, so oklab() / color-mix() / alpha values
    resolve exactly as the browser draws them. */
export function sample(target: Locator): Promise<Sample> {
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

/** Worst contrast of an element's text or icon colour over the pixels drawn
    behind it: for gradients and overlays, which `sample` cannot composite.
    The element is hidden for the screenshot; its box must not be animating. */
export async function worstUnder(target: Locator): Promise<number> {
  await target.scrollIntoViewIfNeeded();
  const page = target.page();
  const { colour, x, y, w, h } = await target.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const r = (el instanceof SVGElement ? el : range).getBoundingClientRect();
    const colour = getComputedStyle(el).color;
    el.setAttribute('data-contrast-probe', '');
    return { colour, x: r.x, y: r.y, w: r.width, h: r.height };
  });
  const hidden = await page.addStyleTag({
    content:
      '[data-contrast-probe], [data-contrast-probe] * { color: transparent !important; transition: none !important; }',
  });
  /* Whole pixels inside the box. */
  const png = await page.screenshot({
    clip: {
      x: Math.ceil(x),
      y: Math.ceil(y),
      width: Math.max(1, Math.floor(x + w) - Math.ceil(x)),
      height: Math.max(1, Math.floor(y + h) - Math.ceil(y)),
    },
  });
  await hidden.evaluate((el) => (el as Element).remove());
  await target.evaluate((el) => el.removeAttribute('data-contrast-probe'));
  return page.evaluate(
    async ({ b64, colour }) => {
      const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
      const img = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, img.width, img.height).data;
      const pixel = document
        .createElement('canvas')
        .getContext('2d', { willReadFrequently: true })!;
      const lum = (rgb: number[]) => {
        const [r, g, b] = rgb.map((c) => {
          const s = c / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      let worst = Infinity;
      for (let i = 0; i < data.length; i += 4) {
        const bg = [data[i], data[i + 1], data[i + 2]];
        /* The colour may be faded, so composite it over each pixel. */
        pixel.fillStyle = `rgb(${bg.join(',')})`;
        pixel.fillRect(0, 0, 1, 1);
        pixel.fillStyle = colour;
        pixel.fillRect(0, 0, 1, 1);
        const fg = Array.from(pixel.getImageData(0, 0, 1, 1).data.slice(0, 3));
        const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
        worst = Math.min(worst, (hi + 0.05) / (lo + 0.05));
      }
      return Math.round(worst * 100) / 100;
    },
    { b64: png.toString('base64'), colour },
  );
}
