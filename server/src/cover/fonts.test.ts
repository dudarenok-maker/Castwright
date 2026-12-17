/* #4013 (plan 302) — designed-cover font loading. CJK tests use the committed
   subsets in __fixtures__/fonts; nothing is downloaded. */

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Fonts from './fonts.js';
import type { FontFile, FontSources } from './fonts.js';

const here = dirname(fileURLToPath(import.meta.url));
const ASSETS = join(here, '../../assets/fonts');
const SUBSETS = join(here, '__fixtures__/fonts');
const CJK = ['SC', 'JP'].flatMap((region) =>
  ['Regular', 'SemiBold'].map((w) => `NotoSerif${region}-${w}`),
);

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const temp = () => mkdtempSync(join(tmpdir(), 'cover-fonts-'));

/** CJK sources read from `dir`, expecting the committed subsets' bytes. */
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

function copySubsets(dir: string): void {
  for (const name of CJK) {
    copyFileSync(join(SUBSETS, `${name}.subset.otf`), join(dir, `${name}.subset.otf`));
  }
}

/* A fresh module per test, so no earlier load can mask a failure. */
let fonts: typeof Fonts;
beforeEach(async () => {
  vi.resetModules();
  fonts = await import('./fonts.js');
});

describe('loadScriptFonts', () => {
  it('fonts load from any path', async () => {
    const dir = join(temp(), 'cover fonts ünï Шрифты 字体');
    mkdirSync(dir);
    copySubsets(dir);
    copyFileSync(join(ASSETS, 'Lora-Regular.ttf'), join(dir, 'Lora-Regular.ttf'));
    copyFileSync(join(ASSETS, 'Lora-SemiBold.ttf'), join(dir, 'Lora-SemiBold.ttf'));
    fonts.setFontSourcesForTest({
      ...cjkSources(dir),
      'Lora-Regular.ttf': { path: join(dir, 'Lora-Regular.ttf') },
      'Lora-SemiBold.ttf': { path: join(dir, 'Lora-SemiBold.ttf') },
    });

    const latin = await fonts.loadScriptFonts('latin');
    const zh = await fonts.loadScriptFonts('cjk-sc');
    const ja = await fonts.loadScriptFonts('cjk-jp');

    expect(latin.regular.familyName).toContain('Lora');
    expect(zh.semibold.postscriptName).toContain('NotoSerifSC');
    expect(ja.regular.postscriptName).toContain('NotoSerifJP');
    expect(zh.latin?.regular.familyName).toContain('Lora');
  });

  it('missing font refuses only its script', async () => {
    fonts.setFontSourcesForTest(cjkSources(temp()));
    const handler = vi.fn();
    fonts.setFontsPendingHandler(handler);

    await expect(fonts.loadScriptFonts('cjk-sc')).rejects.toMatchObject({
      kind: 'fonts-pending',
      script: 'cjk-sc',
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith('cjk-sc');
    await expect(fonts.loadScriptFonts('latin')).resolves.toBeDefined();
  });

  it('wrong hash refuses', async () => {
    const dir = temp();
    copySubsets(dir);
    const noto = join(dir, 'NotoSerifSC-Regular.subset.otf');
    /* One trailing byte: the font still parses, only the hash differs. */
    writeFileSync(noto, Buffer.concat([readFileSync(noto), Buffer.from([0])]));
    const lora = join(dir, 'Lora-Regular.ttf');
    writeFileSync(
      lora,
      Buffer.concat([readFileSync(join(ASSETS, 'Lora-Regular.ttf')), Buffer.from([0])]),
    );

    fonts.setFontSourcesForTest(cjkSources(dir));
    await expect(fonts.loadScriptFonts('cjk-sc')).rejects.toMatchObject({ kind: 'fonts-pending' });

    fonts.setFontSourcesForTest({ 'Lora-Regular.ttf': { path: lora } });
    await expect(fonts.loadScriptFonts('latin')).rejects.toMatchObject({ kind: 'font' });
  });

  it('a file that does not parse refuses with kind font', async () => {
    const path = join(temp(), 'junk.ttf');
    writeFileSync(path, 'not a font');
    fonts.setFontSourcesForTest({ 'Lora-Regular.ttf': { path, sha256: sha256(path) } });
    await expect(fonts.loadScriptFonts('latin')).rejects.toMatchObject({ kind: 'font' });
  });

  it('fonts arriving later are picked up', async () => {
    const dir = temp();
    fonts.setFontSourcesForTest(cjkSources(dir));
    await expect(fonts.loadScriptFonts('cjk-jp')).rejects.toMatchObject({ kind: 'fonts-pending' });

    copySubsets(dir);
    await expect(fonts.loadScriptFonts('cjk-jp')).resolves.toBeDefined();
  });

  it('a CJK file in coverFontsDir is checked against the manifest', async () => {
    const dir = temp();
    copyFileSync(
      join(SUBSETS, 'NotoSerifSC-Regular.subset.otf'),
      join(dir, 'NotoSerifSC-Regular.otf'),
    );
    vi.stubEnv('COVER_FONTS_DIR', dir);
    try {
      await expect(fonts.loadScriptFonts('cjk-sc')).rejects.toMatchObject({
        kind: 'fonts-pending',
        cause: expect.objectContaining({ message: expect.stringContaining('sha256 mismatch') }),
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('coverFontsDir', () => {
  function layout(marker: boolean) {
    const install = temp();
    const repoRoot = join(install, 'releases', 'v1.2.3');
    mkdirSync(repoRoot, { recursive: true });
    if (marker) writeFileSync(join(install, '.current-version'), '1.2.3');
    return { install, repoRoot };
  }

  it('COVER_FONTS_DIR wins', () => {
    const dir = temp();
    expect(fonts.coverFontsDir({ env: { COVER_FONTS_DIR: dir }, ...layout(true) })).toBe(dir);
  });

  it('a versioned install keeps fonts outside the release', () => {
    const { install, repoRoot } = layout(true);
    expect(fonts.coverFontsDir({ env: {}, repoRoot })).toBe(join(install, 'models', 'fonts'));
  });

  it('a checkout under a releases folder without .current-version uses the home dir', () => {
    const { repoRoot } = layout(false);
    const home = temp();
    expect(fonts.coverFontsDir({ env: {}, repoRoot, home })).toBe(
      join(home, '.castwright', 'cover-fonts'),
    );
  });
});

describe('scriptForLanguage', () => {
  it.each([
    ['zh', 'cjk-sc'],
    ['zh-CN', 'cjk-sc'],
    ['ja', 'cjk-jp'],
    ['en', 'latin'],
    ['ru', 'latin'],
    [null, 'latin'],
  ] as const)('%s → %s', (language, script) => {
    expect(fonts.scriptForLanguage(language)).toBe(script);
  });
});

describe('normaliseCoverText', () => {
  it('composes e + U+0301, also across a soft hyphen that is stripped first', () => {
    expect(fonts.normaliseCoverText('Cafe\u0301')).toBe('Caf\u00e9');
    expect(fonts.normaliseCoverText('Cafe\u00ad\u0301')).toBe('Caf\u00e9');
  });

  it('folds the dashes Lora lacks', async () => {
    const out = fonts.normaliseCoverText('Well\u2011Known \u2010 \u2012 \u2015');
    expect(out).toBe('Well-Known - \u2013 \u2014');
    expect(fonts.missingGlyphs(await fonts.loadScriptFonts('latin'), out)).toEqual([]);
  });

  it('a symbol the font lacks is kept and reported missing', async () => {
    const out = fonts.normaliseCoverText('Star \u2605');
    expect(fonts.missingGlyphs(await fonts.loadScriptFonts('latin'), out)).toEqual(['\u2605']);
  });

  it('strips controls, U+FFFD, U+FFFC and default-ignorables, and collapses whitespace', () => {
    expect(fonts.normaliseCoverText('  Ti\u0000t\ufffdl\u200be\u00ad \u0085 A\ufffc  ')).toBe(
      'Title A',
    );
  });

  it('keeps words apart when a tab or line break sits between them', () => {
    expect(fonts.normaliseCoverText('The Name\tof the Wind')).toBe('The Name of the Wind');
    expect(fonts.normaliseCoverText('Le Guin,\nUrsula K.')).toBe('Le Guin, Ursula K.');
    expect(fonts.normaliseCoverText('A\r\nB\fC\vD')).toBe('A B C D');
  });
});

describe('missingGlyphs', () => {
  it('returns the letters of a Greek title Lora cannot draw', async () => {
    const missing = fonts.missingGlyphs(
      await fonts.loadScriptFonts('latin'),
      '\u1f38\u03bb\u03b9\u03ac\u03c2',
    );
    expect(missing).toEqual(['\u1f38', '\u03bb', '\u03b9', '\u03ac', '\u03c2']);
  });

  it('checks a Latin run in a CJK title against Lora and the rest against Noto', async () => {
    fonts.setFontSourcesForTest(cjkSources());
    const zh = await fonts.loadScriptFonts('cjk-sc');
    expect(fonts.splitFontRuns(zh, '煤落委托书 O\u2019Brien。')).toEqual([
      { text: '煤落委托书', latin: false },
      { text: ' O\u2019Brien', latin: true },
      { text: '。', latin: false },
    ]);
    expect(fonts.missingGlyphs(zh, '煤落委托书 O\u2019Brien。')).toEqual([]);
  });
});
