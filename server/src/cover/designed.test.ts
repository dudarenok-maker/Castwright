/* #4013 (plan 302) — the designed cover, judged on the decoded pixels and on the
   SVG handed to sharp. CJK tests use the committed subsets in __fixtures__/fonts;
   nothing is downloaded. */

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Designed from './designed.js';
import type * as Fonts from './fonts.js';
import type { FontFile, FontSources } from './fonts.js';

const seam = vi.hoisted(() => ({ svgs: [] as string[], fail: null as Error | null }));

/* The real sharp, recording the SVG it is handed and able to be made to fail. */
vi.mock('sharp', async (importOriginal) => {
  const actual = await importOriginal<{ default: (...args: unknown[]) => unknown }>();
  return {
    default: (...args: unknown[]) => {
      const [input] = args;
      if (Buffer.isBuffer(input) && input.subarray(0, 4).toString() === '<svg') {
        if (seam.fail) throw seam.fail;
        seam.svgs.push(input.toString('utf8'));
      }
      return actual.default(...args);
    },
  };
});

const here = dirname(fileURLToPath(import.meta.url));
const ASSETS = join(here, '../../assets/fonts');
const SUBSETS = join(here, '__fixtures__/fonts');
const CJK = ['SC', 'JP'].flatMap((region) =>
  ['Regular', 'SemiBold'].map((w) => `NotoSerif${region}-${w}`),
);
const temp = () => mkdtempSync(join(tmpdir(), 'cover-designed-'));
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function cjkSources(dir = SUBSETS): FontSources {
  return Object.fromEntries(
    CJK.map((name) => [
      `${name}.otf` as FontFile,
      {
        path: join(dir, `${name}.subset.otf`),
        sha256: sha256(join(SUBSETS, `${name}.subset.otf`)),
      },
    ]),
  );
}

const BG = '#3C194F';
const GRADIENT: [string, string] = ['#3C194F', '#0F0E0D'];
const LONG_TITLE = 'The Extremely Long Chronicle of the Coalfall Commission '
  .repeat(5)
  .slice(0, 250);
const TITLES: [string, string][] = [
  ['en', 'The Coalfall Commission'],
  ['ru', 'Угольная комиссия'],
  ['zh', '煤落委托书'],
  ['ja', '石炭落ちの依頼'],
  ['en', 'Supercalifragilisticexpialidociouslyunbreakable'],
  ['en', 'A Very Long Title That Certainly Needs To Wrap Onto Several Lines Of Text'],
];

/* A fresh module graph per test, so no earlier font load can mask a failure. */
let designed: typeof Designed;
let fonts: typeof Fonts;
beforeEach(async () => {
  vi.resetModules();
  seam.svgs.length = 0;
  seam.fail = null;
  fonts = await import('./fonts.js');
  designed = await import('./designed.js');
  fonts.setFontSourcesForTest(cjkSources());
});
afterEach(() => vi.restoreAllMocks());

type Input = Parameters<typeof Designed.renderDesignedCover>[0];
const input = (title: string, over: Partial<Input> = {}): Input => ({
  title,
  author: null,
  series: null,
  seriesPosition: null,
  language: 'en',
  gradient: GRADIENT,
  ...over,
});

const flat = (title: string, over: Partial<Input> = {}) =>
  designed.renderDesignedCover(input(title, over), { flatBackground: BG });

/** The pixels that differ clearly from the flat background. */
async function ink(jpeg: Buffer) {
  const sharp = (await import('sharp')).default;
  const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
  const bg = [0x3c, 0x19, 0x4f];
  const points: [number, number][] = [];
  let left = info.width;
  let right = -1;
  let top = info.height;
  let bottom = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const at = (y * info.width + x) * info.channels;
      if (bg.every((v, c) => Math.abs(data[at + c] - v) <= 60)) continue;
      points.push([x, y]);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return { count: points.length, points, left, right, top, bottom };
}

const pathCount = (svg: string) => svg.match(/<path /g)?.length ?? 0;

describe('renderDesignedCover', () => {
  it('renders a 1600x1600 JPEG', async () => {
    const jpeg = await designed.renderDesignedCover(
      input('The Coalfall Commission', {
        author: 'A. N. Author',
        series: 'The Kettle Saga',
        seriesPosition: 2,
      }),
    );
    const sharp = (await import('sharp')).default;
    expect(await sharp(jpeg).metadata()).toMatchObject({
      format: 'jpeg',
      width: 1600,
      height: 1600,
    });
    expect(seam.svgs[0]).toContain('<linearGradient');
    expect(seam.svgs[0]).toContain(GRADIENT[0]);
    expect(seam.svgs[0]).toContain(GRADIENT[1]);
  });

  it('fonts load from any path', async () => {
    const dir = join(temp(), 'cover fonts ünï Шрифты 字体');
    mkdirSync(dir);
    for (const name of CJK) {
      copyFileSync(join(SUBSETS, `${name}.subset.otf`), join(dir, `${name}.subset.otf`));
    }
    for (const lora of ['Lora-Regular.ttf', 'Lora-SemiBold.ttf']) {
      copyFileSync(join(ASSETS, lora), join(dir, lora));
    }
    vi.resetModules();
    const freshFonts = await import('./fonts.js');
    const fresh = await import('./designed.js');
    freshFonts.setFontSourcesForTest({
      ...cjkSources(dir),
      'Lora-Regular.ttf': { path: join(dir, 'Lora-Regular.ttf') },
      'Lora-SemiBold.ttf': { path: join(dir, 'Lora-SemiBold.ttf') },
    });
    for (const [language, title] of TITLES.slice(0, 4)) {
      await expect(
        fresh.renderDesignedCover(input(title, { language, author: 'A' })),
      ).resolves.toBeInstanceOf(Buffer);
    }
  });

  it.each([
    ['Fish & Chips', 10],
    ['A < B', 3],
    ['<b>x</b>', 8],
    ['"Q" & \'A\'', 7],
  ])('characters render literally: %s', async (title, glyphs) => {
    await flat(title);
    expect(seam.svgs[0]).not.toContain('<text');
    expect(pathCount(seam.svgs[0])).toBe(glyphs);

    const { fitTitle } = await import('./text-layout.js');
    const { lines } = fitTitle(await fonts.loadScriptFonts('latin'), title);
    expect(lines.join('').replace(/ /g, '')).toBe(title.replace(/ /g, ''));
  });

  it('empty author renders', async () => {
    await flat('Emma', { author: '' });
    expect(pathCount(seam.svgs[0])).toBe(4);
  });

  it('the author and the series line are drawn below the title', async () => {
    await flat('Emma');
    await flat('Emma', { author: 'Jane', series: 'Kettle', seriesPosition: 2 });
    /* Emma 4 + Jane 4 + "Kettle · 2" 8. */
    expect(seam.svgs.map(pathCount)).toEqual([4, 16]);
  });

  it('zh uses Noto SC; ja uses Noto JP', async () => {
    for (const [language, script, char] of [
      ['zh', 'cjk-sc', '落'],
      ['ja', 'cjk-jp', '落'],
    ] as const) {
      seam.svgs.length = 0;
      await flat(char, { language });
      const noto = await fonts.loadScriptFonts(script);
      expect(noto.semibold.postscriptName).toContain(script === 'cjk-sc' ? 'SC' : 'JP');
      expect(seam.svgs[0]).toContain(`d="${noto.semibold.layout(char).glyphs[0].path.toSVG()}"`);
    }
  });

  it.each([
    ['a symbol Lora lacks', input('Star ★')],
    ['a Greek title on an en book', input('Ἰλιάς')],
    ['a Greek author on a Latin title', input('Iliad', { author: 'Όμηρος' })],
    ['a Greek series on a Latin title', input('Iliad', { series: 'Έπη' })],
  ])('glyph check refuses %s', async (_name, bad) => {
    await expect(designed.renderDesignedCover(bad)).rejects.toMatchObject({
      name: 'DesignedCoverError',
      kind: 'glyphs',
      script: 'latin',
    });
  });

  it.each([
    ['e + U+0301', 'Café', 4],
    ['U+2011', 'Well‑Known', 10],
    ['a C0 control and U+FFFD', 'Ti\u0001t�le', 5],
    ['a zero width space and a soft hyphen', 'Tit​le­', 5],
  ])('normalises %s and renders', async (_name, title, glyphs) => {
    await flat(title);
    expect(pathCount(seam.svgs[0])).toBe(glyphs);
  });

  it('a gradient that is not a hex colour is refused, not written into the SVG', async () => {
    await expect(
      designed.renderDesignedCover(input('Emma', { gradient: ['"/><image href="x', '#000000'] })),
    ).rejects.toMatchObject({ name: 'DesignedCoverError', kind: 'font' });
    expect(seam.svgs).toEqual([]);
  });

  it('an unexpected sharp error surfaces as DesignedCoverError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    seam.fail = new Error('sharp exploded');
    await expect(designed.renderDesignedCover(input('Emma'))).rejects.toMatchObject({
      name: 'DesignedCoverError',
      kind: 'font',
      cause: seam.fail,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[cover]'), seam.fail);
  });
});

describe('pixel oracle', () => {
  it('ink lies inside the text box and is centred', async () => {
    for (const [language, title] of [...TITLES, ['en', LONG_TITLE]]) {
      const box = await ink(await flat(title, { language }));
      expect(box.count, title).toBeGreaterThan(0);
      expect(box.left, title).toBeGreaterThanOrEqual(160);
      expect(box.right, title).toBeLessThan(1440);
      expect(box.top, title).toBeGreaterThanOrEqual(160);
      expect(box.bottom, title).toBeLessThan(1440);
      expect(Math.abs((box.top + box.bottom) / 2 - 800), title).toBeLessThanOrEqual(24);
      expect(Math.abs((box.left + box.right) / 2 - 800), title).toBeLessThanOrEqual(24);
    }
  });

  it('ink amount is plausible', async () => {
    /* Measured from correct renders of TITLES, in order. A blank or a doubled
       render falls outside ±15%. */
    const recorded = [59196, 45420, 29654, 37540, 33381, 130963];
    const counts: number[] = [];
    for (const [language, title] of TITLES) {
      counts.push((await ink(await flat(title, { language }))).count);
    }
    counts.forEach((count, i) => {
      expect(count, TITLES[i][1]).toBeGreaterThan(recorded[i] * 0.85);
      expect(count, TITLES[i][1]).toBeLessThan(recorded[i] * 1.15);
    });
  });

  it('glyphs are upright', async () => {
    const { points, left, right, top, bottom } = await ink(await flat('L'));
    /* The centre of the ink mass: left of and below the middle of its box. An L
       drawn y-up has its bar on top, which lifts the centre above the middle. */
    const mean = (axis: 0 | 1) => points.reduce((sum, p) => sum + p[axis], 0) / points.length;
    expect(mean(0)).toBeLessThan((left + right) / 2 - 4);
    expect(mean(1)).toBeGreaterThan((top + bottom) / 2 + 4);
  });

  it('layout is deterministic: the same input draws the same ink', async () => {
    const first = await ink(await flat('The Coalfall Commission', { author: 'A' }));
    const second = await ink(await flat('The Coalfall Commission', { author: 'A' }));
    expect(second.count).toBe(first.count);
    expect(seam.svgs[1]).toBe(seam.svgs[0]);
  });
});

describe('composeSeriesLine', () => {
  it('series line is language-neutral', () => {
    expect(designed.composeSeriesLine('The Kettle Saga', 2)).toBe('The Kettle Saga · 2');
    expect(designed.composeSeriesLine(null, 2)).toBeNull();
    expect(designed.composeSeriesLine('X', null)).toBe('X');
  });
});
