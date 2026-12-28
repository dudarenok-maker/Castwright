/* PDF structure readers that need direct pdfjs access (#6074).

   This is the one place outside pdf-parse that imports pdfjs-dist. It is safe
   only because server/package.json pins pdfjs-dist to the exact version pdf-parse
   depends on, so a single copy is installed (guarded by pdfjs-single-copy.test.ts).
   Two pdfjs copies in one process share global worker state and crash with
   "API vN does not match Worker vM". parsePdf calls readPdfStructure, which reads the outline and, at extractor version 7 and up, the typography (#6088). */

import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { isLikelyFrontMatterTitle } from './front-matter.js';
import { MAX_HEADING_LEN, isNumberedChapterHeading } from './text.js';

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
    return await outlineOf(doc);
  } finally {
    await doc.destroy();
  }
}

async function outlineOf(doc: PdfDocLike & { getOutline(): Promise<unknown> }): Promise<OutlinePageEntry[] | null> {
  const outline = await doc.getOutline();
  if (!Array.isArray(outline) || outline.length === 0) return null;
  return await convert(doc, outline);
}

/* Reads the outline and the typography of one PDF from ONE loaded document. Called by
   parsePdf. Typography is read only when `needTypography(outline)` says the outline
   did not settle the chapters, since reading every page's fonts is the costly part. */
export async function readPdfStructure(
  data: Uint8Array,
  needTypography: (outline: OutlinePageEntry[] | null) => boolean,
): Promise<{ outline: OutlinePageEntry[] | null; typography: TypoLine[][] | null }> {
  const doc = await getDocument({ data: new Uint8Array(data), verbosity: 0 }).promise;
  try {
    const outline = await outlineOf(doc).catch(() => null);
    const typography = needTypography(outline) ? await typographyOf(doc) : null;
    return { outline, typography };
  } finally {
    await doc.destroy();
  }
}

/* ---- Chapter selection and location (task 4, pure, wired into parsePdf) ---- */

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
  /* True when the line only starts with the title (it is body text that opens with the
     title's words), so the rewrite must keep the line and insert the heading before it. */
  prefix?: boolean;
  /* True when the title was found on two or three adjacent lines (#6118); lineEnd is then the last line's end. */
  wrapped?: boolean;
}

const CONTENTS_RUN_MIN = 3;
const CONTENTS_GAP_MAX_LEN = 60;

/* The rewrite writes `Chapter N: <title>`; parseText reads a line as a heading only up to
   MAX_HEADING_LEN, so a longer one would be body text and the chapter would merge into the
   one before it. Such an entry is not counted as located. */
const fitsHeading = (title: string, locatedSoFar: number): boolean =>
  `Chapter ${locatedSoFar + 1}: ${title}`.length <= MAX_HEADING_LEN;

const fold = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/* One leading `N. ` / `N) ` off every title, recursively (#6063). */
export function stripOutlineNumberPrefix(entries: OutlinePageEntry[]): OutlinePageEntry[] {
  return entries.map((e) => ({
    ...e,
    title: e.title.replace(/^\d{1,3}[.)]\s+(?=\S)/, ''),
    children: stripOutlineNumberPrefix(e.children),
  }));
}

/* The most lines one heading may wrap onto (#6118). */
const WRAP_MAX_LINES = 3;
/* Scripts written without spaces between words. */
const NO_JOIN_SPACE_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/* Chromium glues a wrapped heading's lines in its bookmark (`Long QuietReckoning`). `before` is the
   printed text up to one line break. Puts one space at that join when a letter, digit or , : ; is
   before it and a letter or digit after, unless the line ends in a hyphen or either side is written
   without spaces. */
function spaceAtJoin(title: string, before: string): string {
  if (/[-\u00AD\u2010\u2011]\s*$/u.test(before)) return title;
  const n = fold(before).length;
  for (let i = 1; i < title.length; i++) {
    if (fold(title.slice(0, i)).length !== n) continue;
    if (/[,:;]/.test(title[i])) continue;
    const a = title[i - 1];
    const b = title[i];
    if (!/[\p{L}\p{N},:;]/u.test(a) || !/[\p{L}\p{N}]/u.test(b)) return title;
    if (NO_JOIN_SPACE_RE.test(a) || NO_JOIN_SPACE_RE.test(b)) return title;
    return `${title.slice(0, i)} ${title.slice(i)}`;
  }
  return title;
}

/* Finds each chapter's heading line in the extracted text. Chapters are matched in order,
   each strictly after the previous match, and never reused. pageStarts[i] is the offset
   where page i begins. isContentsRow says whether this pass read the line at an offset as a row of
   a contents list; that depends on joinWrapped. */
export function locateOutlineChapters(
  chapters: OutlinePageEntry[],
  text: string,
  pageStarts: number[],
  opts: { joinWrapped?: boolean } = {},
): { located: LocatedChapter[]; ratio: number; isContentsRow: (lineStart: number) => boolean } {
  const located: LocatedChapter[] = [];
  let cursor = 0;
  let cursorPage = 0;
  /* A null-page entry is only searched once a resolved entry has anchored the cursor:
     from page 0 it would match the contents page, which lists every title in order. */
  let anchored = false;
  const pageOf = (offset: number): number => {
    let p = 0;
    for (let i = 0; i < pageStarts.length; i++) if (pageStarts[i] <= offset) p = i;
    return p;
  };
  /* A contents list is a run of at least three outline titles in outline order on one page,
     with the same number of other lines between consecutive rows: none, or exactly one short
     one (a byline or a page number). A continuous-flow PDF puts that list on a destination
     page, so every row of such a run is skipped. Two adjacent titles are not a list (a part
     title set directly above a chapter heading), and a list sits on one page, so a neighbour
     on another page is a real chapter boundary. */
  const contentsRowCache = new Map<number, Set<number>>();
  const contentsRows = (page: number): Set<number> => {
    const hit = contentsRowCache.get(page);
    if (hit) return hit;
    const rows = new Set<number>();
    contentsRowCache.set(page, rows);
    const pageEnd = page + 1 < pageStarts.length ? pageStarts[page + 1] : text.length;
    const lines: Array<{ start: number; folded: string; length: number }> = [];
    for (let pos = pageStarts[page]; pos < pageEnd; ) {
      let end = text.indexOf('\n', pos);
      if (end === -1 || end > pageEnd) end = pageEnd;
      const raw = text.slice(pos, end);
      const folded = fold(raw);
      if (folded) lines.push({ start: pos, folded, length: raw.trim().length });
      pos = end + 1;
    }
    const wanted = chapters.map((c) => fold(c.title));
    /* Lines the title takes at i: 1, more when it wraps (joinWrapped only), 0 when it is not there. */
    const span = (i: number, w: string): number => {
      let joined = '';
      for (let n = 1; w && lines[i + n - 1] && n <= (opts.joinWrapped ? WRAP_MAX_LINES : 1); n++) {
        joined += lines[i + n - 1].folded;
        if (joined === w) return n;
      }
      return 0;
    };
    for (const gap of [0, 1]) {
      for (let i = 0; i < lines.length; i++) {
        for (let k = 0; k < wanted.length; k++) {
          let len = span(i, wanted[k]);
          if (!len) continue;
          const run = [lines[i].start];
          let at = i;
          for (let next = k + 1; next < wanted.length; next++) {
            const rowAt = at + len + gap;
            const nextLen = span(rowAt, wanted[next]);
            if (!nextLen) break;
            if (gap === 1 && lines[at + len].length > CONTENTS_GAP_MAX_LEN) break;
            run.push(lines[rowAt].start);
            at = rowAt;
            len = nextLen;
          }
          if (run.length >= CONTENTS_RUN_MIN) for (const r of run) rows.add(r);
        }
      }
    }
    return rows;
  };
  const isContentsRow = (lineStart: number): boolean => contentsRows(pageOf(lineStart)).has(lineStart);
  chapters.forEach((chapter, index) => {
    const want = fold(chapter.title);
    if (!want) return;
    let firstPage: number;
    let lastPage: number;
    if (chapter.pageIndex === null) {
      if (!anchored) return;
      firstPage = cursorPage;
      lastPage = cursorPage + 3;
    } else {
      firstPage = chapter.pageIndex;
      lastPage = chapter.pageIndex + 1;
    }
    if (firstPage >= pageStarts.length) return;
    const from = Math.max(pageStarts[firstPage], cursor);
    const to = lastPage + 1 < pageStarts.length ? pageStarts[lastPage + 1] : text.length;
    /* An exact line wins anywhere in the window; a prefix match is only the fallback. */
    const tryWrapped = (): boolean => {
      for (let pos = from; pos < to; ) {
        let end = text.indexOf('\n', pos);
        if (end === -1 || end > to) end = Math.min(to, text.length);
        const next = end + 1;
        let joined = fold(text.slice(pos, end));
        let title = chapter.title;
        for (let n = 2; n <= WRAP_MAX_LINES && joined && joined.length < want.length && want.startsWith(joined) && end + 1 < to; n++) {
          title = spaceAtJoin(title, text.slice(pos, end));
          let end2 = text.indexOf('\n', end + 1);
          if (end2 === -1 || end2 > to) end2 = Math.min(to, text.length);
          const line = fold(text.slice(end + 1, end2));
          if (!line) break;
          joined += line;
          end = end2;
          if (joined === want && !isContentsRow(pos) && fitsHeading(title, located.length)) {
            located.push({ index, lineStart: pos, lineEnd: end, title, wrapped: true });
            cursor = end + 1;
            cursorPage = pageOf(pos);
            if (chapter.pageIndex !== null) anchored = true;
            return true;
          }
        }
        pos = next;
      }
      return false;
    };
    for (const prefix of [false, true]) {
      if (prefix && opts.joinWrapped && tryWrapped()) return;
      if (prefix && want.length < 4) break;
      let pos = from;
      while (pos < to) {
        let end = text.indexOf('\n', pos);
        if (end === -1 || end > to) end = Math.min(to, text.length);
        const folded = fold(text.slice(pos, end));
        if (folded && (prefix ? folded.startsWith(want) : folded === want) && !isContentsRow(pos) && fitsHeading(chapter.title, located.length)) {
          located.push({ index, lineStart: pos, lineEnd: end, title: chapter.title, ...(prefix ? { prefix: true } : {}) });
          cursor = end + 1;
          cursorPage = pageOf(pos);
          if (chapter.pageIndex !== null) anchored = true;
          return;
        }
        pos = end + 1;
      }
    }
  });
  return { located, ratio: chapters.length === 0 ? 0 : located.length / chapters.length, isContentsRow };
}

/* Replaces each located line with `Chapter N: <title>` (N counts from 1 in order), a blank
   line on each side. Same shape as rewriteTitledRuns in pdf.ts. The rest is untouched. A
   prefix-matched line is body text, so the heading goes before it and the line is kept. An
   exact line that is already a chapter label (`CHAPTER I`) stays as it is, so it is not
   retitled `Chapter 1: CHAPTER I`. */
export function rewriteLocatedHeadings(text: string, located: LocatedChapter[]): string {
  let out = '';
  let last = 0;
  located.forEach((l, i) => {
    if (!l.prefix && !l.wrapped && isNumberedChapterHeading(text.slice(l.lineStart, l.lineEnd).trim())) return;
    out +=text.slice(last, l.lineStart) + `\nChapter ${i + 1}: ${l.title}\n`;
    if (l.prefix) {
      out += '\n';
      last = l.lineStart;
    } else {
      last = l.lineEnd;
    }
  });
  return out + text.slice(last);
}

/* Puts each outline title back on the parsed chapter its heading produced. Pairing by
   position is wrong: parseText drops a heading with no body and adds a preamble chapter
   for front matter, so either shifts every title before it. A rewritten heading says which
   entry it was (`Chapter N: <title>` is entry N); a kept chapter label (`CHAPTER I`) is
   matched to the next kept entry whose line it still is. A chapter that matches no entry
   keeps its parseText title (and its titleSynthesized flag). sourceText is the text the
   offsets in `located` index, before rewriteLocatedHeadings. `clean` is what parseText did to
   that text (#6245, readingNoteCleaner): the parsed titles have been through it, so the
   located ones go through it to be found again, and are given back cleaned. */
export function restoreOutlineTitles<T extends { title: string; titleSynthesized?: boolean }>(
  chapters: T[],
  sourceText: string,
  located: LocatedChapter[],
  clean: (s: string) => string = (s) => s,
): T[] {
  const lineOf = (l: LocatedChapter): string => sourceText.slice(l.lineStart, l.lineEnd).trim();
  const kept = located.map((l) => !l.prefix && !l.wrapped && isNumberedChapterHeading(lineOf(l)));
  /* Folded once per line: a chapter that matches none is compared with every kept line. */
  const keptLines = located.map((l, j) => (kept[j] ? fold(clean(lineOf(l))) : ''));
  let keptCursor = 0;
  return chapters.map((c) => {
    let at = -1;
    const m = /^Chapter (\d+): (.*)$/su.exec(c.title);
    const n = m ? Number(m[1]) - 1 : -1;
    if (m && n >= 0 && n < located.length && !kept[n] && fold(clean(located[n].title)) === fold(m[2])) {
      at = n;
    } else {
      const title = fold(c.title);
      for (let j = keptCursor; j < located.length; j++) {
        if (kept[j] && keptLines[j] === title) {
          at = j;
          keptCursor = j + 1;
          break;
        }
      }
    }
    if (at < 0) return c;
    const { titleSynthesized: _drop, ...rest } = c;
    return { ...rest, title: clean(located[at].title) } as T;
  });
}

/* ---- Typography reader and heading detector (read by parsePdf at extractor version 7 and up, #6088) ---- */

export interface TypoLine {
  text: string;
  /* Font size in PDF units: the character-weighted dominant size of the line. */
  size: number;
  /* True when most of the line's characters are set in a bold-weight font. */
  bold: boolean;
  /* Baseline y of the line (PDF units, origin bottom-left). */
  y: number;
}

const BOLD_FONT_RE = /bold|black|heavy|semibold/i;

interface RawTextItem {
  str: string;
  transform: number[];
  height: number;
  fontName: string;
  hasEOL: boolean;
}

interface PendingLine {
  parts: Array<{ text: string; size: number; bold: boolean }>;
  y: number;
}

function finishLine(p: PendingLine): TypoLine | null {
  const text = p.parts.map((x) => x.text).join('').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const bySize = new Map<number, number>();
  let boldChars = 0;
  let total = 0;
  for (const part of p.parts) {
    const n = part.text.trim().length;
    if (n === 0) continue;
    total += n;
    if (part.bold) boldChars += n;
    const key = Math.round(part.size * 10) / 10;
    bySize.set(key, (bySize.get(key) ?? 0) + n);
  }
  let size = 0;
  let best = -1;
  for (const [s, n] of bySize) {
    if (n > best) {
      best = n;
      size = s;
    }
  }
  return { text, size, bold: total > 0 && boldChars * 2 > total, y: p.y };
}

/* Reads every page into typographic lines. Boldness comes from the loaded font's real
   name (page.commonObjs, e.g. "Georgia-Bold"): the style's fontFamily is only the generic
   "serif"/"sans-serif" on the fixtures, so it cannot tell bold from regular. A font that
   cannot be resolved counts as not bold. */
export async function readTypographyLines(data: Uint8Array): Promise<TypoLine[][]> {
  const doc = await getDocument({ data: new Uint8Array(data), verbosity: 0 }).promise;
  try {
    return await typographyOf(doc);
  } finally {
    await doc.destroy();
  }
}

async function typographyOf(doc: Awaited<ReturnType<typeof getDocument>['promise']>): Promise<TypoLine[][]> {
  {
    const pages: TypoLine[][] = [];
    const boldByFont = new Map<string, boolean>();
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      await page.getOperatorList();
      const content = await page.getTextContent();
      const isBold = (fontName: string): boolean => {
        let v = boldByFont.get(fontName);
        if (v === undefined) {
          let name = '';
          try {
            name = String((page.commonObjs.get(fontName) as { name?: string } | null)?.name ?? '');
          } catch {
            name = '';
          }
          if (!name) name = String((content.styles as Record<string, { fontFamily?: string }>)[fontName]?.fontFamily ?? '');
          v = BOLD_FONT_RE.test(name);
          boldByFont.set(fontName, v);
        }
        return v;
      };
      const lines: TypoLine[] = [];
      let cur: PendingLine | null = null;
      const flush = (): void => {
        if (cur) {
          const l = finishLine(cur);
          if (l) lines.push(l);
        }
        cur = null;
      };
      for (const raw of content.items as unknown[]) {
        const item = raw as Partial<RawTextItem>;
        if (typeof item.str !== 'string' || !Array.isArray(item.transform)) continue;
        const y = item.transform[5];
        const size = item.height && item.height > 0 ? item.height : Math.hypot(item.transform[2], item.transform[3]);
        if (cur && item.str.trim() && Math.abs(y - (cur as PendingLine).y) > Math.max(1, size * 0.3)) flush();
        if (item.str) {
          if (!cur) cur = { parts: [], y };
          (cur as PendingLine).parts.push({ text: item.str, size, bold: isBold(String(item.fontName)) });
        }
        if (item.hasEOL) flush();
      }
      flush();
      pages.push(lines);
    }
    return pages;
  }
}

export interface TypoOptions {
  /* A line this many times the body size is a heading. */
  sizeRatio: number;
  /* A normalized line on more than this fraction of pages is a running head or foot. */
  runningPages: number;
  /* Longest heading line, in characters. */
  maxHeadingChars: number;
  /* A numbered (`N. Title`) heading is read as a chapter only when at least this many
     characters of text follow it before the next heading. detectTypoHeadings only. */
  numberedMinGap: number;
  /* Only a candidate among the first this-many lines of its page (running heads and feet
     not counted) can be a chapter heading (#6088). detectTypoHeadings only. */
  pageTopLines: number;
  /* The chapter level is the largest heading style whose lines sit at least this many
     characters apart (median), and the chosen headings must too (#6088). */
  levelMinGap: number;
  /* parsePdf keeps the non-typography result when the typography chapter count is within
     this many of it, or lower than it (#6088). Read by parsePdf, not by the detector. */
  bandChapters: number;
}

/* Starting values; task 8 calibrates them on the library sweep (see decision 3 in #6074's
   decision comment). */
export const TYPO_DEFAULTS: TypoOptions = {
  sizeRatio: 1.2,
  runningPages: 0.3,
  maxHeadingChars: 80,
  numberedMinGap: 600,
  pageTopLines: 3,
  levelMinGap: 3000,
  bandChapters: 2,
};

const SENTENCE_END_RE = /[.!?;:,]["')\]”’]*$/u;
const HEADING_START_RE = /^[\p{L}\p{N}]/u;
const SINGLE_LETTER_RE = /^\p{L}$/u;
const NUMBERED_RE = /^(\d{1,3})[.)]\s+\S/;
const NEVER_RUNNING_RE = /^(?:chapter|part|book|volume|section)\b/i;
const Y_TOLERANCE = 8;

const normalizeLine = (t: string): string => t.toLowerCase().replace(/\d+/g, '').replace(/\s+/g, ' ').trim();

function weightedMedianSize(pages: TypoLine[][]): number {
  const weights = new Map<number, number>();
  for (const page of pages) for (const l of page) weights.set(l.size, (weights.get(l.size) ?? 0) + l.text.length);
  const sizes = [...weights.keys()].sort((a, b) => a - b);
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  let acc = 0;
  for (const s of sizes) {
    acc += weights.get(s) ?? 0;
    if (acc * 2 >= total) return s;
  }
  return 0;
}

/* Normalized texts that repeat as running heads or feet. Digits are stripped so "Page 12"
   and a bare page number both fold. A text counts when it sits at a similar y on more than
   runningPages of the pages (and at least 3 pages), or on more than 3 pages that are mostly neighbours. Lines that
   open with Chapter/Part/Book/Volume/Section are never running heads: "Chapter 1" and
   "Chapter 2" fold together but are chapter openers. */
function runningHeadKeys(pages: TypoLine[][], opts: TypoOptions): Set<string> {
  const occ = new Map<string, Array<{ page: number; y: number }>>();
  pages.forEach((lines, page) => {
    for (const l of lines) {
      const key = normalizeLine(l.text);
      if (NEVER_RUNNING_RE.test(l.text.trim())) continue;
      const list = occ.get(key) ?? [];
      list.push({ page, y: l.y });
      occ.set(key, list);
    }
  });
  const running = new Set<string>();
  for (const [key, list] of occ) {
    let best: Set<number> = new Set();
    for (const a of list) {
      const near = new Set(list.filter((b) => Math.abs(b.y - a.y) <= Y_TOLERANCE).map((b) => b.page));
      if (near.size > best.size) best = near;
    }
    const ps = [...best].sort((a, b) => a - b);
    const byFraction = ps.length >= 3 && ps.length > opts.runningPages * pages.length;
    const gaps = ps.slice(1).map((p, i) => p - ps[i]).sort((a, b) => a - b);
    const medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : Infinity;
    const byCount = ps.length > 3 && medianGap <= 2;
    if (byFraction || byCount) running.add(key);
  }
  return running;
}

interface Candidate {
  flat: number;
  pageIndex: number;
  text: string;
  num: number | null;
  size: number;
  bold: boolean;
  /* Position among the page's lines, running heads and feet not counted. */
  rank: number;
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};

/* Picks the chapter headings from typographic lines. Pure (#6088). Steps, in order:

   1. Candidates: a short line (<= 80 chars) starting with a letter or digit, other than a line
      of a single letter (a drop cap, owner-approved 2026-12-21), that is either
      sizeRatio x the body size, or bold at body size or larger and alone (the next line on
      the page is not bold, and it ends without sentence punctuation). Running heads and
      feet are excluded and do not count towards a line's rank on its page.
   2. Page-top: keep the candidates among the first pageTopLines lines of their page.
   3. Chapter level: group those by style (size to the nearest 0.5 pt, bold), largest first
      (bold first on a tie), and take the FIRST style with at least 2 lines whose median gap
      (characters between consecutive lines of the style) is at least levelMinGap. Within it,
      numbered (`1. Title`) headings are subordinate: when 2 or more word-titled headings
      exist the numbered ones are dropped; otherwise only the first chain that counts
      1, 2, 3... in order is kept (see firstQualifyingChain, which sees EVERY candidate, so
      a contents list with blurbs does not become the chain). Fewer than 2 declines the
      whole tier: it never falls through to the next style.
   4. Gate: 2 <= count <= pages / 2 and median gap >= levelMinGap, else [].

   Not an option: the 0.5 pt style rounding and the median definition (sorted[floor(n/2)]). */
export function detectTypoHeadings(
  pages: TypoLine[][],
  opts: TypoOptions = TYPO_DEFAULTS,
): Array<{ pageIndex: number; text: string }> {
  const body = weightedMedianSize(pages);
  if (body <= 0) return [];
  const running = runningHeadKeys(pages, opts);

  const candidates: Candidate[] = [];
  const flatLines: TypoLine[] = [];
  pages.forEach((lines, pageIndex) => {
    let rank = 0;
    lines.forEach((l, i) => {
      const flat = flatLines.length;
      flatLines.push(l);
      const isRunning = running.has(normalizeLine(l.text));
      const myRank = isRunning ? Number.POSITIVE_INFINITY : rank++;
      if (l.text.length > opts.maxHeadingChars || !HEADING_START_RE.test(l.text)) return;
      if (isRunning) return;
      /* A one-letter line is a decorative drop cap, never a heading (it still counted towards rank). */
      if (SINGLE_LETTER_RE.test(l.text.trim())) return;
      const big = l.size >= opts.sizeRatio * body;
      const next = lines[i + 1];
      const alone = l.bold && l.size >= body && !(next && next.bold) && !SENTENCE_END_RE.test(l.text);
      if (!big && !alone) return;
      const m = NUMBERED_RE.exec(l.text);
      candidates.push({ flat, pageIndex, text: l.text, num: m ? Number(m[1]) : null, size: l.size, bold: l.bold, rank: myRank });
    });
  });

  const prefix = [0];
  for (const l of flatLines) prefix.push(prefix[prefix.length - 1] + l.text.length);
  /* Characters of every line strictly between consecutive lines of the list. */
  const gapsOf = (cs: Candidate[]): number[] => cs.slice(1).map((c, i) => prefix[c.flat] - prefix[cs[i].flat + 1]);

  const top = candidates.filter((c) => c.rank < opts.pageTopLines);
  const styles = new Map<string, Candidate[]>();
  for (const c of top) {
    const k = `${Math.round(c.size * 2) / 2}|${c.bold ? 1 : 0}`;
    styles.set(k, [...(styles.get(k) ?? []), c]);
  }
  const ordered = [...styles.entries()]
    .map(([k, list]) => ({ size: Number(k.split('|')[0]), bold: k.endsWith('|1'), list }))
    .sort((x, y) => y.size - x.size || Number(y.bold) - Number(x.bold));

  const level = ordered.find((st) => st.list.length >= 2 && median(gapsOf(st.list)) >= opts.levelMinGap);
  if (!level) return [];

  const words = level.list.filter((c) => c.num === null);
  const numbered = level.list.filter((c) => c.num !== null);
  let picked: Candidate[];
  if (words.length >= 2) {
    picked = words;
  } else {
    picked = firstQualifyingChain(numbered, candidates, flatLines, opts);
    if (picked.length < 2) picked = words;
  }
  if (picked.length < 2) return [];
  if (picked.length > pages.length / 2 || median(gapsOf(picked)) < opts.levelMinGap) return [];
  return picked.map((c) => ({ pageIndex: c.pageIndex, text: c.text }));
}

const BACK_MATTER_RE =
  /^(?:notes?|endnotes?|footnotes?|references|bibliography|index|appendix|appendices|acknowledge?ments?|glossary|about the author)\b/i;

/* The numbered headings that are chapters: those with enough text after them (so a contents
   list with blurbs, numbered points and in-chapter lists drop out), taken before any
   back-matter heading, as the first chain that counts 1, 2, 3... in order. A restart such as
   numbered notes cannot extend the chain: it only ever continues from the last number. */
function firstQualifyingChain(
  numbered: Candidate[],
  all: Candidate[],
  lines: TypoLine[],
  opts: TypoOptions,
): Candidate[] {
  const gapAfter = (c: Candidate): number => {
    const nextHeading = all.find((o) => o.flat > c.flat)?.flat ?? lines.length;
    let n = 0;
    for (let i = c.flat + 1; i < nextHeading; i++) n += lines[i].text.length;
    return n;
  };
  const first = numbered[0]?.flat ?? 0;
  const cutoff = all.find((c) => c.num === null && c.flat > first && BACK_MATTER_RE.test(c.text))?.flat ?? Infinity;
  const chain: Candidate[] = [];
  let expected = 1;
  for (const c of numbered) {
    if (c.flat >= cutoff) break;
    if (c.num === expected && gapAfter(c) >= opts.numberedMinGap) {
      chain.push(c);
      expected++;
    }
  }
  return chain.length >= 2 ? chain : [];
}

/* Chapter headings anywhere on the page (#6118): bold AND at least sizeRatio x body. Up to three
   adjacent lines of one style on a page are one wrapped heading, unless a line opens with its own
   number; a longer block is not a heading at all. The chapter level is the largest style with 2+
   headings and a median gap of levelMinGap; every heading of it is taken. Declines when a larger style
   that is not bold also qualifies, since that is then the chapter level and the bold lines are
   sections. A larger plain line directly above a chosen heading (a chapter number) does not count. Pure. */
export function detectAnywhereHeadings(
  pages: TypoLine[][],
  opts: TypoOptions = TYPO_DEFAULTS,
): Array<{ pageIndex: number; text: string }> {
  const body = weightedMedianSize(pages);
  if (body <= 0) return [];
  const running = runningHeadKeys(pages, opts);
  interface Head { from: number; to: number; pageIndex: number; text: string; size: number; bold: boolean; lines: number; dead: boolean }
  const all: Head[] = [];
  const prefix = [0];
  pages.forEach((lines, pageIndex) => {
    let prev: Head | null = null;
    for (const l of lines) {
      const flat = prefix.length - 1;
      prefix.push(prefix[flat] + l.text.length);
      const size = Math.round(l.size * 2) / 2;
      const ok =
        l.size >= opts.sizeRatio * body && l.text.length <= opts.maxHeadingChars &&
        !running.has(normalizeLine(l.text)) && !SINGLE_LETTER_RE.test(l.text.trim());
      if (ok && prev && prev.bold === l.bold && prev.size === size && !NUMBERED_RE.test(l.text)) {
        prev.text += ` ${l.text}`;
        prev.to = flat;
        prev.lines++;
        if (prev.lines > WRAP_MAX_LINES || !fitsHeading(prev.text, 98)) prev.dead = true;
        continue;
      }
      prev = null;
      if (!ok || !HEADING_START_RE.test(l.text)) continue;
      prev = { from: flat, to: flat, pageIndex, text: l.text, size, bold: l.bold, lines: 1, dead: false };
      all.push(prev);
    }
  });
  const heads = all.filter((h) => !h.dead);
  const gapOf = (hs: Head[]): number => median(hs.slice(1).map((h, i) => prefix[h.from] - prefix[hs[i].to + 1]));
  const level = (list: Head[]): { size: number; list: Head[] } | undefined => {
    const m = new Map<number, Head[]>();
    for (const h of list) m.set(h.size, [...(m.get(h.size) ?? []), h]);
    return [...m.entries()].map(([size, hs]) => ({ size, list: hs })).sort((a, b) => b.size - a.size)
      .find((s) => s.list.length >= 2 && gapOf(s.list) >= opts.levelMinGap);
  };
  const chosen = level(heads.filter((h) => h.bold));
  if (!chosen || chosen.list.length > pages.length / 2) return [];
  const below = new Set(chosen.list.map((h) => h.from));
  const plain = level(heads.filter((h) => !h.bold && !below.has(h.to + 1)));
  if (plain && plain.size > chosen.size) return [];
  return chosen.list.map((h) => ({ pageIndex: h.pageIndex, text: h.text }));
}
