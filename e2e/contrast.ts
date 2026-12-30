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
