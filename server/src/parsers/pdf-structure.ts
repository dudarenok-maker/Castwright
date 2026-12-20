/* PDF structure readers that need direct pdfjs access (#6074).

   This is the one place outside pdf-parse that imports pdfjs-dist. It is safe
   only because server/package.json pins pdfjs-dist to the exact version pdf-parse
   depends on, so a single copy is installed (guarded by pdfjs-single-copy.test.ts).
   Two pdfjs copies in one process share global worker state and crash with
   "API vN does not match Worker vM". Not wired into parsePdf yet. */

import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { isLikelyFrontMatterTitle } from './front-matter.js';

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

/* ---- Chapter selection and location (task 4, pure, not wired into parsePdf) ---- */

/* Minimum located ÷ chapters ratio at which an outline is trusted to drive chapter
   splitting. See decision 3 in #6074's decision comment; task 8 calibrates it. */
export const OUTLINE_TRUST_RATIO = 0.8;

const NUMBER_WORDS =
  'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty';
const PART_LABEL_RE = new RegExp(
  `^(?:part|book|volume)\\s+(?:\\d+|[ivxlc]+|${NUMBER_WORDS})(?:\\s*[:.\\-\\u2013\\u2014]\\s*.*)?$`,
  'i',
);

/* Top-level outline entries that are chapters. Front matter is dropped; a Part, Book or
   Volume entry with at least two children is replaced by those children. Nothing else
   is descended into, so a chapter that holds numbered sections stays one chapter. */
export function selectOutlineChapters(entries: OutlinePageEntry[]): OutlinePageEntry[] {
  const out: OutlinePageEntry[] = [];
  for (const entry of entries) {
    if (!entry.title || isLikelyFrontMatterTitle(entry.title)) continue;
    if (PART_LABEL_RE.test(entry.title) && entry.children.length >= 2) out.push(...entry.children);
    else out.push(entry);
  }
  return out;
}

export interface LocatedChapter {
  index: number;
  /* Character offsets of the matched line in the text: [lineStart, lineEnd), the
     terminating newline excluded. */
  lineStart: number;
  lineEnd: number;
  title: string;
}

const fold = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/* Finds each chapter's heading line in the extracted text. Chapters are matched in order,
   each strictly after the previous match, and never reused. pageStarts[i] is the offset
   where page i begins. */
export function locateOutlineChapters(
  chapters: OutlinePageEntry[],
  text: string,
  pageStarts: number[],
): { located: LocatedChapter[]; ratio: number } {
  const located: LocatedChapter[] = [];
  let cursor = 0;
  let cursorPage = 0;
  const pageOf = (offset: number): number => {
    let p = 0;
    for (let i = 0; i < pageStarts.length; i++) if (pageStarts[i] <= offset) p = i;
    return p;
  };
  chapters.forEach((chapter, index) => {
    const want = fold(chapter.title);
    if (!want) return;
    let firstPage: number;
    let lastPage: number;
    if (chapter.pageIndex === null) {
      firstPage = cursorPage;
      lastPage = cursorPage + 3;
    } else {
      firstPage = chapter.pageIndex;
      lastPage = chapter.pageIndex + 1;
    }
    if (firstPage >= pageStarts.length) return;
    const from = Math.max(pageStarts[firstPage], cursor);
    const to = lastPage + 1 < pageStarts.length ? pageStarts[lastPage + 1] : text.length;
    let pos = from;
    while (pos < to) {
      let end = text.indexOf('\n', pos);
      if (end === -1 || end > to) end = Math.min(to, text.length);
      const folded = fold(text.slice(pos, end));
      if (folded && (folded === want || (want.length >= 4 && folded.startsWith(want)))) {
        located.push({ index, lineStart: pos, lineEnd: end, title: chapter.title });
        cursor = end + 1;
        cursorPage = pageOf(pos);
        return;
      }
      pos = end + 1;
    }
  });
  return { located, ratio: chapters.length === 0 ? 0 : located.length / chapters.length };
}

/* Replaces each located line with `Chapter N: <title>` (N counts from 1 in order), a blank
   line on each side. Same shape as rewriteTitledRuns in pdf.ts. The rest is untouched. */
export function rewriteLocatedHeadings(text: string, located: LocatedChapter[]): string {
  let out = '';
  let last = 0;
  located.forEach((l, i) => {
    out += text.slice(last, l.lineStart) + `\nChapter ${i + 1}: ${l.title}\n`;
    last = l.lineEnd;
  });
  return out + text.slice(last);
}
