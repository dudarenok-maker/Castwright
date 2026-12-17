/* #4013 (plan 302) — fonts for the designed cover.

   Fonts are read as BUFFERS and parsed by fontkit, so the install path never
   matters and no system text engine is involved. Lora is committed under
   server/assets/fonts; the Noto Serif CJK files are downloaded into
   coverFontsDir() and checked against server/assets/fonts/cjk-manifest.json.

   This module never imports the downloader: index.ts registers it through
   setFontsPendingHandler. */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fontkit from 'fontkit';
import type { Font } from 'fontkit';
import { resolveUpgradePaths } from '../upgrade/paths.js';

export type CoverScript = 'latin' | 'cjk-sc' | 'cjk-jp';

export interface ScriptFonts {
  regular: Font;
  semibold: Font;
  /** CJK scripts only: Lora, which draws the Latin and Cyrillic runs of a CJK title. */
  latin?: { regular: Font; semibold: Font };
}

export interface CjkManifest {
  fonts: { file: string; url: string; mirrorUrl: string; size: number; sha256: string }[];
}

export class DesignedCoverError extends Error {
  constructor(
    readonly kind: 'fonts-pending' | 'font' | 'glyphs',
    readonly script: CoverScript,
    options?: ErrorOptions,
  ) {
    super(`designed cover unavailable (${kind}, ${script})`, options);
    this.name = 'DesignedCoverError';
  }
}

/* server/src/cover (or server/dist/cover) → the repo or release root. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const ASSET_DIR = join(REPO_ROOT, 'server', 'assets', 'fonts');

/* cyrealtype/Lora-Cyrillic@2d53b449b60e185b39f671b44fded83e0910ad30, fonts/ttf. */
const LORA_SHA256 = {
  'Lora-Regular.ttf': 'c72a925082ba55885e7b4ead25d34a3c91fa44edda72a16a3a2983fc7fa7cef3',
  'Lora-SemiBold.ttf': 'a9f5bbcebb6b53d53b6d7d571b2076f3db4931026693397200f69801b6701a81',
} as const;

type LoraFile = keyof typeof LORA_SHA256;
export type FontFile = LoraFile | `NotoSerif${'SC' | 'JP'}-${'Regular' | 'SemiBold'}.otf`;

export function scriptForLanguage(language: string | null): CoverScript {
  const tag = (language ?? '').trim().toLowerCase();
  if (tag.startsWith('zh')) return 'cjk-sc';
  if (tag === 'ja' || tag.startsWith('ja-') || tag.startsWith('ja_')) return 'cjk-jp';
  return 'latin';
}

/** Where the downloaded CJK fonts live: COVER_FONTS_DIR, else
    <installRoot>/models/fonts on a versioned install, else ~/.castwright/cover-fonts. */
export function coverFontsDir(
  opts: { repoRoot?: string; env?: NodeJS.ProcessEnv; home?: string } = {},
): string {
  const env = opts.env ?? process.env;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  /* Relative to server/, so the server and the CLI agree from any directory. */
  if (env.COVER_FONTS_DIR) return resolve(repoRoot, 'server', env.COVER_FONTS_DIR);
  const { isVersioned, installRoot } = resolveUpgradePaths(repoRoot, env);
  /* A checkout that merely sits under a folder named `releases` has no pointer
     file (launch.mjs requires both markers). */
  if (isVersioned && existsSync(join(installRoot, '.current-version'))) {
    return join(installRoot, 'models', 'fonts');
  }
  return join(opts.home ?? homedir(), '.castwright', 'cover-fonts');
}

export async function readCjkManifest(): Promise<CjkManifest> {
  return JSON.parse(await readFile(join(ASSET_DIR, 'cjk-manifest.json'), 'utf8')) as CjkManifest;
}

/* ── Sources, cache, pending handler ─────────────────────────────────── */

export type FontSources = Partial<Record<FontFile, { path: string; sha256?: string }>>;

let testSources: FontSources = {};
const cache = new Map<CoverScript, Promise<ScriptFonts>>();
let pendingHandler: ((script: CoverScript) => void) | null = null;

/** Test seam: override where a font file is read from, and (for the committed
    CJK subsets) the sha256 it must have. Clears the loaded fonts. */
export function setFontSourcesForTest(map: FontSources): void {
  testSources = map;
  cache.clear();
}

export function setFontsPendingHandler(fn: (script: CoverScript) => void): void {
  pendingHandler = fn;
}

async function readChecked(path: string, sha256: string): Promise<Buffer> {
  const bytes = await readFile(path);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) throw new Error(`sha256 mismatch for ${path}`);
  return bytes;
}

function parse(bytes: Buffer): Font {
  const font = fontkit.create(bytes);
  if ('fonts' in font) throw new Error('font collections are not supported');
  return font;
}

async function loadLora(file: LoraFile, script: CoverScript): Promise<Font> {
  const source = testSources[file];
  try {
    return parse(
      await readChecked(source?.path ?? join(ASSET_DIR, file), source?.sha256 ?? LORA_SHA256[file]),
    );
  } catch (cause) {
    throw new DesignedCoverError('font', script, { cause });
  }
}

async function loadNoto(file: FontFile, script: CoverScript): Promise<Font> {
  let bytes: Buffer;
  try {
    const source = testSources[file];
    const sha256 =
      source?.sha256 ?? (await readCjkManifest()).fonts.find((f) => f.file === file)?.sha256;
    if (!sha256) throw new Error(`${file} is not in the CJK font manifest`);
    bytes = await readChecked(source?.path ?? join(coverFontsDir(), file), sha256);
  } catch (cause) {
    try {
      pendingHandler?.(script);
    } catch (err) {
      console.warn('[cover] fonts-pending handler failed', err);
    }
    throw new DesignedCoverError('fonts-pending', script, { cause });
  }
  try {
    return parse(bytes);
  } catch (cause) {
    throw new DesignedCoverError('font', script, { cause });
  }
}

async function load(script: CoverScript): Promise<ScriptFonts> {
  const latin = {
    regular: await loadLora('Lora-Regular.ttf', script),
    semibold: await loadLora('Lora-SemiBold.ttf', script),
  };
  if (script === 'latin') return latin;
  const region = script === 'cjk-sc' ? 'SC' : 'JP';
  /* One after the other, so a missing pair calls the pending handler once. */
  return {
    regular: await loadNoto(`NotoSerif${region}-Regular.otf`, script),
    semibold: await loadNoto(`NotoSerif${region}-SemiBold.otf`, script),
    latin,
  };
}

export function loadScriptFonts(script: CoverScript): Promise<ScriptFonts> {
  let pending = cache.get(script);
  if (!pending) {
    pending = load(script);
    cache.set(script, pending);
    /* Never cache a failure: fonts downloaded after start must be picked up. */
    pending.catch(() => {
      if (cache.get(script) === pending) cache.delete(script);
    });
  }
  return pending;
}

/* ── Text ────────────────────────────────────────────────────────────── */

/** What is checked is what is drawn: separators to spaces, strip, NFC, fold dashes, collapse whitespace. */
export function normaliseCoverText(s: string): string {
  return (
    s
      /* Tab and line breaks are word separators: map them before the strip removes them. */
      .replace(/[\t\n\r\f\v]/g, ' ')
      .replace(/[\u0000-\u001f\u007f-\u009f\ufffc\ufffd\p{Default_Ignorable_Code_Point}]/gu, '')
      .normalize('NFC')
      /* Lora has no U+2010, U+2011, U+2012 or U+2015. */
      .replace(/[\u2010\u2011]/g, '-')
      .replace(/\u2012/g, '\u2013')
      .replace(/\u2015/g, '\u2014')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/* Fullwidth forms (U+FF00-FFEF) are Latin by script but belong to the CJK font. */
const LATIN_LETTER = /(?![\uff00-\uffef])[\p{Script=Latin}\p{Script=Cyrillic}]/u;
/* Spaces, digits and punctuation that go with whichever run they sit in. */
const NEUTRAL = /[\u0020-\u0040\u005b-\u0060\u007b-\u007e\u00a0-\u00bf\u2010-\u205f\p{M}]/u;

export interface FontRun {
  text: string;
  latin: boolean;
}

/** Splits text into the runs each font draws. In a CJK title, Latin and Cyrillic
    letters, with the punctuation and digits beside them, are drawn with Lora. */
export function splitFontRuns(fonts: ScriptFonts, text: string): FontRun[] {
  if (!text) return [];
  const lora = fonts.latin;
  if (!lora) return [{ text, latin: true }];

  const chars = [...text];
  const kinds = chars.map((c) =>
    LATIN_LETTER.test(c) ? 'latin' : NEUTRAL.test(c) ? 'neutral' : 'script',
  );
  const latin = kinds.map((k) => k === 'latin');
  for (let i = 0; i < chars.length; i++) {
    if (kinds[i] !== 'neutral') continue;
    let end = i;
    while (end < chars.length && kinds[end] === 'neutral') end++;
    if (kinds[i - 1] === 'latin' || kinds[end] === 'latin') {
      for (let j = i; j < end; j++) {
        latin[j] = lora.regular.hasGlyphForCodePoint(chars[j].codePointAt(0)!);
      }
    }
    i = end - 1;
  }

  const runs: FontRun[] = [];
  chars.forEach((c, i) => {
    const last = runs[runs.length - 1];
    if (last && last.latin === latin[i]) last.text += c;
    else runs.push({ text: c, latin: latin[i] });
  });
  return runs;
}

/** The characters (each once) that the font drawing their run has no glyph for. */
export function missingGlyphs(fonts: ScriptFonts, text: string): string[] {
  const missing = new Set<string>();
  for (const run of splitFontRuns(fonts, text)) {
    const faces = run.latin && fonts.latin ? fonts.latin : fonts;
    for (const c of run.text) {
      const cp = c.codePointAt(0)!;
      if (!faces.regular.hasGlyphForCodePoint(cp) || !faces.semibold.hasGlyphForCodePoint(cp)) {
        missing.add(c);
      }
    }
  }
  return [...missing];
}
