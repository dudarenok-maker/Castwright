// #6046: sweep a local Calibre library, comparing PDF chapter detection with the
// sibling EPUB's chapter count. Run with:  npx tsx docs/testing/6046-library-sweep.mjs
//   CALIBRE_LIBRARY_DIR  library root (never hardcoded here)
//   SWEEP_OUT_DIR        where results.json / results.csv are written
// Books are only ever referred to as their sorted index; titles are not written.
// Read-only on the library. An unreadable or encrypted file is logged and skipped.
import { readdirSync, readFileSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parsePdf } from '../../server/src/parsers/pdf.ts';
import { parseEpub } from '../../server/src/parsers/epub.ts';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../../server/src/parsers/version.ts';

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

const rows = [];
let n = 0;
for (const pdfPath of pdfs) {
  n += 1;
  const row = { book: n, pdfBytes: statSync(pdfPath).size };
  const opts = { extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION };
  try {
    const s = stats(await parsePdf(readFileSync(pdfPath), { fileName: 'book.pdf', ...opts }));
    Object.assign(row, { pdfChapters: s.count, pdfShort: s.short, pdfMaxShare: +s.maxShare.toFixed(3), pdfChars: s.total });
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
  console.log(`#${n} pdf=${row.pdfChapters ?? '-'} epub=${row.epubChapters ?? '-'}`);
}

const cols = ['book', 'pdfBytes', 'pdfChapters', 'epubChapters', 'pdfShort', 'pdfMaxShare', 'pdfChars', 'epubChars', 'pdfError', 'epubError'];
writeFileSync(join(outDir, 'results.json'), JSON.stringify(rows, null, 2));
writeFileSync(join(outDir, 'results.csv'), [cols.join(','), ...rows.map((r) => cols.map((c) => r[c] ?? '').join(','))].join('\n'));
console.log(`done: ${rows.length} pdfs`);
