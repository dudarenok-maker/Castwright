// #6046: sweep a local Calibre library, comparing PDF chapter detection with the
// sibling EPUB's chapter count. Run with:  npx tsx docs/testing/6046-library-sweep.mjs
//   CALIBRE_LIBRARY_DIR  library root (never hardcoded here)
//   SWEEP_OUT_DIR        where results.json / results.csv are written
//   SWEEP_EXTRACTOR_VERSION  optional; run at this extractor version instead of the current one
//                        (#6074: the "before" run of a before/after pair uses the previous version)
// Books are only ever referred to as their sorted index; titles are not written.
// Read-only on the library. An unreadable or encrypted file is logged and skipped.
import { readdirSync, readFileSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parsePdf } from '../../server/src/parsers/pdf.ts';
import { parseEpub } from '../../server/src/parsers/epub.ts';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../../server/src/parsers/version.ts';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { normalizePdfText } from '../../server/src/parsers/pdf.ts';
import {
  OUTLINE_TRUST_RATIO,
  detectTypoHeadings,
  locateOutlineChapters,
  readPdfStructure,
  selectOutlineChapters,
} from '../../server/src/parsers/pdf-structure.ts';

/* pdf-parse is a server dependency, so resolve it from server/ rather than from docs/. */
const { PDFParse } = await import(
  pathToFileURL(createRequire(new URL('../../server/package.json', import.meta.url)).resolve('pdf-parse')).href
);

const EXTRACTOR_VERSION = process.env.SWEEP_EXTRACTOR_VERSION
  ? Number(process.env.SWEEP_EXTRACTOR_VERSION)
  : MANUSCRIPT_EXTRACTOR_VERSION;
if (!Number.isInteger(EXTRACTOR_VERSION) || EXTRACTOR_VERSION < 1 || EXTRACTOR_VERSION > MANUSCRIPT_EXTRACTOR_VERSION) {
  console.error('SWEEP_EXTRACTOR_VERSION must be an integer from 1 to ' + MANUSCRIPT_EXTRACTOR_VERSION);
  process.exit(2);
}

const root = process.env.CALIBRE_LIBRARY_DIR;
const outDir = process.env.SWEEP_OUT_DIR;
if (!root || !outDir) {
  console.error('set CALIBRE_LIBRARY_DIR and SWEEP_OUT_DIR');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

const pdfs = [...walk(root)].filter((p) => p.toLowerCase().endsWith('.pdf')).sort();
const stats = (m) => {
  const lens = m.chapters.map((c) => c.body.length);
  const total = lens.reduce((a, b) => a + b, 0);
  return {
    count: m.chapters.length,
    short: lens.filter((n) => n < 500).length,
    maxShare: total ? Math.max(...lens) / total : 0,
    total,
  };
};

const BARE_NUMERAL_RE = /^(?:\d{1,4}|[IVXLCDM]{1,8})\.?$/;

/* Body size as detectTypoHeadings reads it: the median line size, weighted by characters. */
function bodySize(pages) {
  const weights = new Map();
  for (const page of pages) for (const l of page) weights.set(l.size, (weights.get(l.size) ?? 0) + l.text.length);
  const sizes = [...weights.keys()].sort((a, b) => a - b);
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  let acc = 0;
  for (const s of sizes) {
    acc += weights.get(s);
    if (acc * 2 >= total) return s;
  }
  return sizes[sizes.length - 1] ?? 0;
}

/* Which tier produced the chapter split, re-derived from the same exported functions parsePdf
   uses, in the same order: outline, then the numeral heuristic, else none (the typography tier is held back, #6088).
   Numbers only: the outline trust ratio (null when there is no usable outline) and the body size. */
async function structurePath(buffer, version) {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  let text;
  const pageStarts = [];
  try {
    const r = await parser.getText({ pageJoiner: '' });
    text = r.text;
    let at = 0;
    for (const p of r.pages) {
      pageStarts.push(at);
      at += p.text.length + 2;
    }
  } finally {
    await parser.destroy();
  }
  const out = { path: 'none', outlineRatio: null, bodySize: null };
  if (version >= 6) {
    const structure = await readPdfStructure(new Uint8Array(buffer), () => true).catch(() => null);
    if (structure) {
      if (structure.outline) {
        const selected = selectOutlineChapters(structure.outline);
        if (selected.length >= 2) {
          const { ratio } = locateOutlineChapters(selected, text, pageStarts);
          out.outlineRatio = +ratio.toFixed(3);
          if (ratio >= OUTLINE_TRUST_RATIO) return { ...out, path: 'outline' };
        }
      }
      if (structure.typography) {
        out.bodySize = +bodySize(structure.typography).toFixed(2);
        const headings = detectTypoHeadings(structure.typography).filter((h) => !BARE_NUMERAL_RE.test(h.text.trim()));
        if (headings.length >= 2) {
          const entries = selectOutlineChapters(
            headings.map((h) => ({ title: h.text, pageIndex: h.pageIndex, children: [] })),
          );
          const { ratio } = locateOutlineChapters(entries, text, pageStarts);
          /* held back from version 6 (#6088): recorded, but not a path parsePdf takes */
          if (entries.length >= 2 && ratio >= OUTLINE_TRUST_RATIO) out.typoHeld = true;
        }
      }
    }
  }
  if (version >= 5 && normalizePdfText(text, pageStarts) !== text) return { ...out, path: 'numeral' };
  return out;
}

const rows = [];
let n = 0;
for (const pdfPath of pdfs) {
  n += 1;
  const row = { book: n, pdfBytes: statSync(pdfPath).size };
  const opts = { extractorVersion: EXTRACTOR_VERSION };
  try {
    const s = stats(await parsePdf(readFileSync(pdfPath), { fileName: 'book.pdf', ...opts }));
    Object.assign(row, { pdfChapters: s.count, pdfShort: s.short, pdfMaxShare: +s.maxShare.toFixed(3), pdfChars: s.total });
    try {
      Object.assign(row, await structurePath(readFileSync(pdfPath), EXTRACTOR_VERSION));
    } catch (e) {
      row.pathError = String(e?.message ?? e).slice(0, 120);
    }
  } catch (e) {
    row.pdfError = String(e?.message ?? e).slice(0, 120);
    console.error(`book #${n}: pdf skipped: ${row.pdfError}`);
  }
  const epubPath = pdfPath.slice(0, -4) + '.epub';
  let hasEpub = true;
  try { statSync(epubPath); } catch { hasEpub = false; }
  if (hasEpub) {
    try {
      const s = stats(await parseEpub(readFileSync(epubPath), { fileName: 'book.epub', sourcePath: epubPath, ...opts }));
      Object.assign(row, { epubChapters: s.count, epubChars: s.total });
    } catch (e) {
      row.epubError = String(e?.message ?? e).slice(0, 120);
      console.error(`book #${n}: epub skipped: ${row.epubError}`);
    }
  }
  rows.push(row);
  console.log(`#${n} pdf=${row.pdfChapters ?? '-'} epub=${row.epubChapters ?? '-'} path=${row.path ?? '-'}`);
}

const cols = ['book', 'pdfBytes', 'pdfChapters', 'epubChapters', 'pdfShort', 'pdfMaxShare', 'pdfChars', 'epubChars', 'path', 'typoHeld', 'outlineRatio', 'bodySize', 'pdfError', 'epubError', 'pathError'];
writeFileSync(join(outDir, 'results.json'), JSON.stringify(rows, null, 2));
writeFileSync(join(outDir, 'results.csv'), [cols.join(','), ...rows.map((r) => cols.map((c) => r[c] ?? '').join(','))].join('\n'));
console.log(`done: ${rows.length} pdfs`);
