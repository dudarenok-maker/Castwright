/* PDF structure readers that need direct pdfjs access (#6074).

   This is the one place outside pdf-parse that imports pdfjs-dist. It is safe
   only because server/package.json pins pdfjs-dist to the exact version pdf-parse
   depends on, so a single copy is installed (guarded by pdfjs-single-copy.test.ts).
   Two pdfjs copies in one process share global worker state and crash with
   "API vN does not match Worker vM". Not wired into parsePdf yet. */

import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

export interface OutlinePageEntry {
  title: string;
  /* 0-based page index of the destination, or null when it cannot be resolved. */
  pageIndex: number | null;
  children: OutlinePageEntry[];
}

interface RawOutlineNode {
  title?: unknown;
  dest?: unknown;
  items?: unknown;
}

interface PdfDocLike {
  getDestination(name: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
}

async function resolvePageIndex(doc: PdfDocLike, dest: unknown): Promise<number | null> {
  try {
    let explicit: unknown = dest;
    if (typeof dest === 'string') explicit = await doc.getDestination(dest);
    if (!Array.isArray(explicit) || explicit.length === 0) return null;
    const target = explicit[0];
    if (typeof target === 'number' && Number.isInteger(target) && target >= 0) return target;
    if (target && typeof target === 'object') {
      const idx = await doc.getPageIndex(target);
      return Number.isInteger(idx) && idx >= 0 ? idx : null;
    }
    return null;
  } catch {
    return null;
  }
}

async function convert(doc: PdfDocLike, nodes: unknown): Promise<OutlinePageEntry[]> {
  if (!Array.isArray(nodes)) return [];
  const out: OutlinePageEntry[] = [];
  for (const node of nodes as RawOutlineNode[]) {
    out.push({
      title: typeof node?.title === 'string' ? node.title.trim() : '',
      pageIndex: await resolvePageIndex(doc, node?.dest),
      children: await convert(doc, node?.items),
    });
  }
  return out;
}

/* Reads the bookmark tree with each entry's destination page index. Returns null
   when the PDF has no outline. Pass the bytes you can spare: pdfjs takes ownership
   of the array, so this copies defensively. */
export async function readOutlineWithPages(data: Uint8Array): Promise<OutlinePageEntry[] | null> {
  const doc = await getDocument({ data: new Uint8Array(data), verbosity: 0 }).promise;
  try {
    const outline = await doc.getOutline();
    if (!Array.isArray(outline) || outline.length === 0) return null;
    return await convert(doc, outline);
  } finally {
    await doc.destroy();
  }
}
