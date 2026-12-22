// #6046: sweep a local Calibre library, comparing PDF chapter detection with the
// sibling EPUB's chapter count. Run with:  npx tsx docs/testing/6046-library-sweep.mjs
//   CALIBRE_LIBRARY_DIR  library root (never hardcoded here)
//   SWEEP_OUT_DIR        where results.json / results.csv are written
//   SWEEP_SHARD          optional i/n (1-based): sweep only every n-th book, writing results-<i>of<n>.json / .csv,
//                        so several processes can split the library (#6118). Book numbers come from the full
//                        list, and parseMs is left out because the processes slow each other down.
//   SWEEP_EXTRACTOR_VERSION  optional; run at this extractor version instead of the current one
//                        (#6074, #6088: the "before" run of a before/after pair uses the previous version)
// Each row of an unsharded run also records parseMs, the wall time of the PDF parse alone (#6088 import-cost check).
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
import { parseText } from '../../server/src/parsers/text.ts';
import {
  OUTLINE_TRUST_RATIO,
  TYPO_DEFAULTS,
  detectAnywhereHeadings,
  detectTypoHeadings,
  locateOutlineChapters,
  readPdfStructure,
  restoreOutlineTitles,
  rewriteLocatedHeadings,
  selectOutlineChapters,
  stripOutlineNumberPrefix,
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
const shard = /^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env.SWEEP_SHARD ?? '');
const [shardAt, shardOf] = shard ? [Number(shard[1]), Number(shard[2])] : [1, 1];
if (process.env.SWEEP_SHARD && (!shard || shardAt > shardOf)) {
  console.error('SWEEP_SHARD must be i/n with 1 <= i <= n');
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
   uses, in the same order: outline, then (version 7 and above, #6088) chapter-level typography, then the
   numeral heuristic, else none. 'typography' means the tier produced a candidate selection that passed the trust
   ratio; parsePdf still keeps it only when it moves the chapter count by more than TYPO_DEFAULTS.bandChapters,
   so a book can read 'typography' here and still come out on the non-typography text. At version 6 the tier is not
   wired in: the same candidate is recorded as typoHeld and the path is not 'typography'.
   Version 8 (#6118) adds three paths over the version-7 result: 'outline-joined' (the outline is trusted only
   when a wrapped heading is found too), 'outline-stripped' (one leading number stripped from each bookmark
   title) and 'anywhere' (bold headings anywhere on the page). Each is named only when parsePdf would take it,
   which needs the version-7 chapters and the candidate's chapters, so those are parsed here.
   Numbers only: the outline trust ratio (null when there is no usable outline) and the body size. */
const titleKey = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/* The version-8 candidates in parsePdf's order; null when the version-7 result `base` stands. */
function overBasePath(base, structure, text, pageStarts) {
  const viaEntries = (from) => {
    const selected = selectOutlineChapters(from);
    const { located, ratio } = locateOutlineChapters(selected, text, pageStarts, { joinWrapped: true });
    if (selected.length < 2 || ratio < OUTLINE_TRUST_RATIO) return null;
    const { chapters } = parseText(rewriteLocatedHeadings(text, located), {
      fileName: 'book.pdf',
      format: 'plaintext',
      extractorVersion: 8,
    });
    return restoreOutlineTitles(chapters, text, located).length;
  };
  const more = (count) => count !== null && count > base.length + TYPO_DEFAULTS.bandChapters;
  const { outline, typography } = structure;
  if (outline) {
    const joined = viaEntries(outline);
    if (joined !== null && joined >= base.length) return 'outline-joined';
    if (more(viaEntries(stripOutlineNumberPrefix(outline)))) return 'outline-stripped';
  }
  if (!typography) return null;
  const heads = detectAnywhereHeadings(typography, TYPO_DEFAULTS);
  const usable = heads.filter((h) => !BARE_NUMERAL_RE.test(h.text.trim()));
  if (usable.length < 2) return null;
  if (!more(viaEntries(usable.map((h) => ({ title: h.text, pageIndex: h.pageIndex, children: [] }))))) return null;
  const found = heads.map((h) => titleKey(h.text)).filter(Boolean);
  /* As in parsePdf, the titles compared are those from before the equal-count bookmark swap. Only the
     non-typography result is swapped; a typography result has over `bandChapters` more chapters. */
  const plain = parseText(normalizePdfText(text, pageStarts), {
    fileName: 'book.pdf',
    format: 'plaintext',
    extractorVersion: 7,
  }).chapters;
  const own = plain.length === base.length ? plain : base;
  const kept = own.filter((c) => {
    const k = titleKey(c.title);
    return k && found.some((h) => h.endsWith(k) || k.endsWith(h));
  }).length;
  return base.length > 3 && kept / base.length < 0.5 ? null : 'anywhere';
}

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
      if (version >= 8) {
        if (structure.typography) out.bodySize = +bodySize(structure.typography).toFixed(2);
        const base = (await parsePdf(Buffer.from(buffer), { fileName: 'book.pdf', extractorVersion: 7 })).chapters;
        const taken = overBasePath(base, structure, text, pageStarts);
        if (taken) return { ...out, path: taken };
      }
      if (structure.typography) {
        out.bodySize = +bodySize(structure.typography).toFixed(2);
        const headings = detectTypoHeadings(structure.typography, TYPO_DEFAULTS).filter((h) => !BARE_NUMERAL_RE.test(h.text.trim()));
        if (headings.length >= 2) {
          const entries = selectOutlineChapters(
            headings.map((h) => ({ title: h.text, pageIndex: h.pageIndex, children: [] })),
          );
          const { ratio } = locateOutlineChapters(entries, text, pageStarts);
          if (entries.length >= 2 && ratio >= OUTLINE_TRUST_RATIO) {
            /* version 7 and above (#6088): a path parsePdf takes, subject to the band; below, held back */
            if (version >= 7) return { ...out, path: 'typography' };
            out.typoHeld = true;
          }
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
  if ((n - 1) % shardOf !== shardAt - 1) continue;
  const row = { book: n, pdfBytes: statSync(pdfPath).size };
  const opts = { extractorVersion: EXTRACTOR_VERSION };
  try {
    const buf = readFileSync(pdfPath);
    const t0 = performance.now();
    const parsed = await parsePdf(buf, { fileName: 'book.pdf', ...opts });
    if (!shard) row.parseMs = Math.round(performance.now() - t0);
    const s = stats(parsed);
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

const cols = ['book', 'pdfBytes', 'pdfChapters', 'epubChapters', 'pdfShort', 'pdfMaxShare', 'pdfChars', 'epubChars', 'path', 'typoHeld', 'outlineRatio', 'bodySize', 'parseMs', 'pdfError', 'epubError', 'pathError'];
const outName = shard ? `results-${shardAt}of${shardOf}` : 'results';
writeFileSync(join(outDir, outName + '.json'), JSON.stringify(rows, null, 2));
writeFileSync(join(outDir, outName + '.csv'), [cols.join(','), ...rows.map((r) => cols.map((c) => r[c] ?? '').join(','))].join('\n'));
console.log(`done: ${rows.length} pdfs`);
