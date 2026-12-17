/* #4013 (plan 302) — designed-cover text layout. CJK tests use the committed
   subsets in __fixtures__/fonts; nothing is downloaded. */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  loadScriptFonts,
  setFontSourcesForTest,
  type FontFile,
  type ScriptFonts,
} from './fonts.js';
import {
  fitTitle,
  layoutLines,
  measureLine,
  shapeLine,
  TEXT_BOX_WIDTH,
  TITLE_SIZES,
} from './text-layout.js';

const SUBSETS = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__/fonts');

let latin: ScriptFonts;
let zh: ScriptFonts;
let ja: ScriptFonts;

beforeAll(async () => {
  setFontSourcesForTest(
    Object.fromEntries(
      ['SC', 'JP']
        .flatMap((region) => ['Regular', 'SemiBold'].map((w) => `NotoSerif${region}-${w}`))
        .map((name) => {
          const path = join(SUBSETS, `${name}.subset.otf`);
          const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
          return [`${name}.otf` as FontFile, { path, sha256 }];
        }),
    ),
  );
  latin = await loadScriptFonts('latin');
  zh = await loadScriptFonts('cjk-sc');
  ja = await loadScriptFonts('cjk-jp');
});

/** A width that holds `text` at `size` and nothing wider. */
const widthOf = (fonts: ScriptFonts, text: string, size = 100) =>
  measureLine(fonts, text, size) + 0.5;

const split = (fonts: ScriptFonts, text: string, maxWidth: number) =>
  layoutLines(fonts, text, 100, maxWidth, 20, { splitWords: true }).lines;

const LONG_TITLE = 'The Extremely Long Chronicle of the Coalfall Commission '
  .repeat(5)
  .slice(0, 250);

describe('layoutLines', () => {
  it('long unbroken word breaks by character within maxWidth', () => {
    const word = 'Supercalifragilisticexpialidociously';
    const result = layoutLines(latin, word, 100, 500, 20, { splitWords: true });

    expect(result.lines.length).toBeGreaterThan(1);
    expect(result.lines.join('')).toBe(word);
    for (const line of result.lines) expect(measureLine(latin, line, 100)).toBeLessThanOrEqual(500);
    expect(result).toMatchObject({ splitWord: true, truncated: false });
  });

  it('a word wider than the line is reported, not split, with splitWords false', () => {
    const result = layoutLines(latin, 'a Supercalifragilistic b', 100, 500, 20, {
      splitWords: false,
    });
    expect(result.lines).toEqual(['a', 'Supercalifragilistic', 'b']);
    expect(result.splitWord).toBe(true);
  });

  it('CJK breaks between ideographs and never starts a line with 。', () => {
    expect(split(zh, '煤落委托书', widthOf(zh, '煤落'))).toEqual(['煤落', '委托', '书']);
    expect(split(zh, '煤落。委托', widthOf(zh, '煤落'))).toEqual(['煤', '落。', '委托']);
  });

  it('kinsoku', () => {
    for (const closer of ['”', '’', '…', '—']) {
      const lines = split(latin, `aaaa${closer}bbbb`, widthOf(latin, 'aaaa'));
      expect(lines.join('')).toBe(`aaaa${closer}bbbb`);
      for (const line of lines) expect(line.startsWith(closer)).toBe(false);

      const spaced = `aaaa ${closer} bbbb`;
      for (const line of split(latin, spaced, widthOf(latin, 'aaaa'))) {
        expect(line.startsWith(closer)).toBe(false);
      }
    }
    for (const opener of ['“', '‘']) {
      const text = `aaaa${opener}aa`;
      expect(split(latin, text, widthOf(latin, `aaaa${opener}`))).toEqual(['aaaa', `${opener}aa`]);
    }
  });

  it('breaks before an opening quote between ideographs, not after it', () => {
    expect(split(zh, '煤落“委托书', widthOf(zh, '煤落“'))).toEqual(['煤落', '“委托', '书']);
  });

  it('splits by grapheme cluster, not by code point', () => {
    const e = 'q́';
    const lines = split(latin, e.repeat(6), widthOf(latin, e.repeat(2)));
    expect(lines.join('')).toBe(e.repeat(6));
    for (const line of lines) expect(line.startsWith('́')).toBe(false);
  });

  it('author longer than one line ends in …', () => {
    const author = 'Bartholomew Featherstonehaugh-Cholmondeley '.repeat(4);
    const result = layoutLines(latin, author, 56, TEXT_BOX_WIDTH, 1, {
      splitWords: true,
      weight: 'regular',
    });
    expect(result.truncated).toBe(true);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatch(/…$/);
    expect(measureLine(latin, result.lines[0], 56, 'regular')).toBeLessThanOrEqual(TEXT_BOX_WIDTH);
  });
});

describe('measureLine', () => {
  it('ligatures are measured as drawn', () => {
    const drawn = shapeLine(latin, 'office', 100);
    const glyphs = drawn.flatMap((r) => r.run.glyphs);
    expect(glyphs.length).toBeLessThan('office'.length);

    const advances = drawn.reduce(
      (sum, r) =>
        sum + r.run.positions.reduce((a, p) => a + p.xAdvance, 0) * (100 / r.font.unitsPerEm),
      0,
    );
    expect(measureLine(latin, 'office', 100)).toBeCloseTo(advances, 6);
  });

  it('Latin runs in a CJK title use Lora', () => {
    const lora = latin.semibold;
    const expected = (lora.layout('O’Brien').advanceWidth * 100) / lora.unitsPerEm;
    expect(measureLine(zh, 'O’Brien', 100)).toBeCloseTo(expected, 6);

    const run = shapeLine(zh, '煤落委托书 O’Brien', 100).at(-1)!;
    expect(run.font.familyName).toContain('Lora');
    expect(run.width).toBeCloseTo(
      (lora.layout(' O’Brien').advanceWidth * 100) / lora.unitsPerEm,
      6,
    );
  });
});

describe('fitTitle', () => {
  it('a short title stays at 140 px', () => {
    expect(fitTitle(latin, 'Emma')).toEqual({ sizePx: 140, lines: ['Emma'] });
  });

  it('the size steps end at 72', () => {
    expect(TITLE_SIZES).toEqual([140, 132, 124, 116, 108, 100, 92, 84, 76, 72]);
  });

  it('long words shrink instead of splitting', () => {
    for (const [word, most] of [
      ['Kriminalgeschichten', 124],
      ['Достопримечательности', 100],
    ] as const) {
      const fitted = fitTitle(latin, word);
      expect(fitted.lines).toEqual([word]);
      expect(fitted.sizePx).toBeLessThanOrEqual(most);
    }
  });

  it('a 250-character title fits in 4 lines at ≥72 px with a trailing …', () => {
    expect(LONG_TITLE).toHaveLength(250);
    const fitted = fitTitle(latin, LONG_TITLE);
    expect(fitted.sizePx).toBeGreaterThanOrEqual(72);
    expect(fitted.lines).toHaveLength(4);
    expect(fitted.lines[3]).toMatch(/…$/);
    for (const line of fitted.lines) {
      expect(measureLine(latin, line, fitted.sizePx)).toBeLessThanOrEqual(TEXT_BOX_WIDTH);
    }
  });

  it('layout is deterministic', () => {
    const titles: [ScriptFonts, string][] = [
      [latin, 'The Coalfall Commission'],
      [latin, 'Угольная комиссия'],
      [zh, '煤落委托书'],
      [ja, '石炭落ちの依頼'],
      [latin, 'Supercalifragilisticexpialidociouslyunbreakable'],
      [latin, 'A Very Long Title That Certainly Needs To Wrap Onto Several Lines Of Text'],
    ];
    const layout = () => titles.map(([fonts, title]) => fitTitle(fonts, title));
    const first = layout();
    expect(layout()).toEqual(first);
    expect(first).toMatchInlineSnapshot(`
      [
        {
          "lines": [
            "The Coalfall",
            "Commission",
          ],
          "sizePx": 140,
        },
        {
          "lines": [
            "Угольная",
            "комиссия",
          ],
          "sizePx": 140,
        },
        {
          "lines": [
            "煤落委托书",
          ],
          "sizePx": 140,
        },
        {
          "lines": [
            "石炭落ちの依頼",
          ],
          "sizePx": 140,
        },
        {
          "lines": [
            "Supercalifragilisticexpialidociouslyu",
            "nbreakable",
          ],
          "sizePx": 72,
        },
        {
          "lines": [
            "A Very Long Title",
            "That Certainly Needs",
            "To Wrap Onto",
            "Several Lines Of Text",
          ],
          "sizePx": 124,
        },
      ]
    `);
  });
});
