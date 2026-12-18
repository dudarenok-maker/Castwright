/* #4013 (plan 302) — the designed cover: title, author and series line over a
   two-stop gradient. Every glyph is drawn as an outline <path> from the font's
   own buffer, so sharp only rasterises shapes: no text engine, no system fonts,
   no external references. */

import sharp from 'sharp';
import {
  DesignedCoverError,
  loadScriptFonts,
  missingGlyphs,
  normaliseCoverText,
  scriptForLanguage,
  type ScriptFonts,
} from './fonts.js';
import {
  fitTitle,
  layoutLines,
  shapeLine,
  TEXT_BOX_WIDTH,
  type FontWeight,
  type ShapedRun,
} from './text-layout.js';

const SIZE = 1600;
/* The --canvas and --peach-soft tokens of src/styles.css. */
const TITLE_FILL = '#FFFDFB';
const DETAIL_FILL = '#FCDED7';
const AUTHOR_SIZE = 56;
const SERIES_SIZE = 48;
const LINE_HEIGHT = 1.2;
const AUTHOR_GAP = 72;
const SERIES_GAP = 32;
const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

export interface DesignedCoverInput {
  title: string;
  author: string | null;
  series: string | null;
  seriesPosition: number | null;
  language: string | null;
  gradient: [string, string];
}

export function composeSeriesLine(series: string | null, position: number | null): string | null {
  if (!series) return null;
  return position === null ? series : `${series} · ${position}`;
}

interface Line {
  runs: ShapedRun[];
  sizePx: number;
  fill: string;
  /** Baseline, relative to the top of the type block. */
  baseline: number;
}

interface Glyph {
  d: string;
  fill: string;
  scale: number;
  x: number;
  y: number;
  top: number;
  bottom: number;
}

function typeBlock(fonts: ScriptFonts, title: string, author: string, series: string): Line[] {
  const lines: Line[] = [];
  let y = 0;
  const add = (text: string, sizePx: number, weight: FontWeight, fill: string) => {
    lines.push({
      runs: shapeLine(fonts, text, sizePx, weight),
      sizePx,
      fill,
      baseline: y + sizePx,
    });
    y += sizePx * LINE_HEIGHT;
  };
  const addDetail = (text: string, sizePx: number, gap: number) => {
    if (!text) return;
    y += gap;
    const [line] = layoutLines(fonts, text, sizePx, TEXT_BOX_WIDTH, 1, {
      splitWords: true,
      weight: 'regular',
    }).lines;
    add(line, sizePx, 'regular', DETAIL_FILL);
  };

  const fitted = fitTitle(fonts, title);
  for (const line of fitted.lines) add(line, fitted.sizePx, 'semibold', TITLE_FILL);
  addDetail(author, AUTHOR_SIZE, AUTHOR_GAP);
  addDetail(series, SERIES_SIZE, SERIES_GAP);
  return lines;
}

/** Places each inked glyph, its line centred on the canvas. */
function placeGlyphs(lines: Line[]): Glyph[] {
  const glyphs: Glyph[] = [];
  for (const line of lines) {
    let x = (SIZE - line.runs.reduce((sum, r) => sum + r.width, 0)) / 2;
    for (const { font, run } of line.runs) {
      const scale = line.sizePx / font.unitsPerEm;
      run.glyphs.forEach((glyph, i) => {
        const position = run.positions[i];
        /* Spaces have no outline. */
        if (glyph.path.commands.length) {
          const y = line.baseline - position.yOffset * scale;
          glyphs.push({
            d: glyph.path.toSVG(),
            fill: line.fill,
            scale,
            x: x + position.xOffset * scale,
            y,
            top: y - glyph.bbox.maxY * scale,
            bottom: y - glyph.bbox.minY * scale,
          });
        }
        x += position.xAdvance * scale;
      });
    }
  }
  return glyphs;
}

function toSvg(glyphs: Glyph[], gradient: [string, string], flatBackground?: string): string {
  /* Centre on the ink, not on the line boxes, so every script sits the same. */
  const shift = glyphs.length
    ? (SIZE - Math.min(...glyphs.map((g) => g.top)) - Math.max(...glyphs.map((g) => g.bottom))) / 2
    : 0;
  const [from, to] = gradient;
  const paths = glyphs.map(
    (g) =>
      /* Font outlines are y-up; the negative y scale turns them upright. */
      `<path d="${g.d}" fill="${g.fill}" transform="matrix(${g.scale} 0 0 ${-g.scale} ${g.x} ${g.y + shift})"/>`,
  );
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">` +
    `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/>` +
    `</linearGradient>` +
    `<rect width="${SIZE}" height="${SIZE}" fill="${flatBackground ?? 'url(#bg)'}"/>` +
    paths.join('') +
    `</svg>`
  );
}

/** A 1600x1600 JPEG. Every failure is a DesignedCoverError. */
export async function renderDesignedCover(
  input: DesignedCoverInput,
  /** Test seam: one flat colour in place of the gradient, for the pixel tests. */
  options: { flatBackground?: string } = {},
): Promise<Buffer> {
  const script = scriptForLanguage(input.language);
  try {
    /* The gradient comes from stored state and goes into the SVG as written. */
    if (!input.gradient.every((c) => HEX_COLOUR.test(c))) {
      throw new Error('the cover gradient is not a pair of hex colours');
    }
    const fonts = await loadScriptFonts(script);
    const title = normaliseCoverText(input.title);
    const author = normaliseCoverText(input.author ?? '');
    const series = normaliseCoverText(composeSeriesLine(input.series, input.seriesPosition) ?? '');
    if ([title, author, series].some((text) => missingGlyphs(fonts, text).length)) {
      throw new DesignedCoverError('glyphs', script);
    }
    const glyphs = placeGlyphs(typeBlock(fonts, title, author, series));
    const svg = toSvg(glyphs, input.gradient, options.flatBackground);
    return await sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
  } catch (cause) {
    if (cause instanceof DesignedCoverError) throw cause;
    console.warn('[cover] the designed cover could not be rendered', cause);
    throw new DesignedCoverError('font', script, { cause });
  }
}
