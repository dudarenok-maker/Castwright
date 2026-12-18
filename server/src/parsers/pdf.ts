/* PDF parser — extracts text via pdf-parse, then runs through the text parser
   so chapter detection logic is shared. PDF metadata title takes precedence.
   Audio-tag note: pdf-parse strips all formatting, so only the all-caps
   dialogue heuristic in parseText can introduce `[shouting]` tags from PDFs;
   italic/bold emphasis cues are unrecoverable here.

   Outline note: when the PDF has a top-level bookmark tree, we use it to
   replace parseText-derived chapter titles (which are often just
   "Chapter N" because pdf-parse strips styled headings). Splitting by
   outline page destinations is intentionally out of scope — page-to-
   text-offset mapping is fragile under running headers / multi-column
   layouts. Title-only replacement covers the common case (well-authored
   PDFs with a clean outline) safely.

   One pdfjs: pdf-parse 2 bundles its own pdfjs and exposes the bookmark
   tree via getInfo().outline, so text, metadata, AND outline all come from a
   single PDFParse instance / single document load. We deliberately do NOT
   also import pdfjs-dist directly — two pdfjs copies in one process share
   global worker state and collide (an "API vN does not match Worker vM"
   crash under tsx/dev), so the separate outline reader was removed in the
   deps round-3 migration. */

import { PDFParse } from 'pdf-parse';
import { parseText, parseSeriesFromTitle, isNumberedChapterHeading } from './text.js';
import type { ParsedManuscript } from './text.js';
import { isLikelyFrontMatterTitle } from './front-matter.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from './version.js';

interface OutlineEntry {
  title?: unknown;
}

/* Top-level chapter titles from a pdf-parse 2 outline tree (getInfo().outline,
   the same bookmark structure pdfjs' getOutline() returns). Returns null when
   there's no usable outline — the caller treats null as "fall back to the
   parseText-derived titles". Front-matter entries (Copyright, Dedication, …)
   are filtered before the caller aligns the count against the chapter count.
   Pure + exported so pdf.test.ts and pdf-real.test.ts can drive it directly. */
export function extractOutlineTitles(outline: unknown): string[] | null {
  if (!Array.isArray(outline) || outline.length === 0) return null;
  const titles: string[] = [];
  for (const entry of outline as OutlineEntry[]) {
    const t = typeof entry?.title === 'string' ? entry.title.trim() : '';
    if (!t) continue;
    if (isLikelyFrontMatterTitle(t)) continue;
    titles.push(t);
  }
  return titles.length > 0 ? titles : null;
}

/* Bare-numeral chapter openers (#6046). Many typeset PDFs set a chapter opener as
   a styled number on a line of its own ("7", "7."), which pdf-parse delivers as a
   lone-numeral line; CHAPTER_HEADING_RE (text.ts) needs a keyword plus a number, so
   parseText never sees a heading and the book collapses to one or two chapters.
   This rewrites such a line to "Chapter N" BEFORE parseText, so the existing
   detector (and its subtitle merge) applies unchanged. It lives here, not in
   text.ts, so the TXT / Markdown / EPUB paths cannot be affected: they never call it.

   A text that already has MIN_RUN keyword-and-number headings (`CHAPTER I.`, `Chapter
   One`, `Chapter 3: Title`; text.ts' isNumberedChapterHeading, the test parseText's own
   split uses) is left alone: parseText splits it already, and numbered sections inside
   its chapters must not re-split it.

   Otherwise a numeral line is rewritten only inside a RUN that starts at 1: at least
   MIN_RUN lines, each one more than the last, with at least MIN_BODY characters of text
   between neighbours. (A book that restarts at 1, for example per part, gives
   one run per part.) It is deliberately conservative:
   - a line must be a lone number with a blank line before it (a page number
     glued under a paragraph, a list item or a year inside prose is no candidate),
     and must not sit in a column of one- or two-character lines (a vertical text
     extraction or a table of contents);
   - a run whose median spacing is under MIN_MEDIAN_GAP (about a page of text),
     or whose spacing is near-constant over a long run and holds no sections, looks like
     running page numbers or numbered paragraphs and is left alone. Numbered points or recipe steps
     longer than that are indistinguishable from short chapters and are read as such;
   - a run is built from its first 1 outwards: the next member is the first later numeral
     one higher, and the numerals between two members must read as the numbered
     sections of the first (1, 2, 3, ...). A numeral that would also continue such a
     section run is a member only when a restart at 1 follows it (an opener with
     sections of its own); with nothing after it, it is the next section. Sections
     inside chapters therefore stay in their chapters, whatever their number or length;
   - a run that starts within a typical chapter past an accepted run's last member and is
     shorter, at least OPENER_SPACING times as tightly spaced, or begins less than 1/OPENER_SPACING
     of its own spacing past that member (an intro, not a chapter), is that run's sections,
     not a second set of chapters;
   - a run whose numerals are the first line of at least FOLIO_PAGE_SHARE of the
     pages it spans is a running folio drawn first on each page, whatever
     the page length, and is left alone; plates and blanks (a page under PLATE_CHARS
     that does not open with a numeral) are not counted, and chapters of two or more
     pages, mid-page openers or several openers on one page fall short. This needs the
     page boundaries, so it applies only when the caller passes them (parsePdf does). */
const MIN_RUN = 3;
const MIN_BODY = 200;
const MIN_MEDIAN_GAP = 2000;
const MIN_FOLLOWING_LINE = 3;
const UNIFORM_RUN = 8;
const UNIFORM_CV = 0.15;
const FOLIO_PAGE_SHARE = 0.6;
const PLATE_CHARS = 600;
const OPENER_SPACING = 2;
const MAX_GAP_NUMERALS = 64;
const MAX_STRAY_NUMERALS = 2;
const TAIL_WINDOW = 64;
const NUMERAL_LINE_RE = /^\s*(\d{1,4})[.)]?\s*$/;
/* `N. Title` (#6063): a number, a dot, a short title that starts with a letter. */
const TITLED_LINE_RE = /^\s*(\d{1,3})\.\s+(\p{L}.{0,58})$/u;
const SENTENCE_END_RE = /[.,;:!?]\s*$/;

interface NumeralLine {
  index: number;
  value: number;
  offset: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isTooTight(gaps: number[]): boolean {
  return median(gaps) < MIN_MEDIAN_GAP;
}

function isTooUniform(gaps: number[]): boolean {
  if (gaps.length + 1 < UNIFORM_RUN) return false;
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const variance = gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length;
  return Math.sqrt(variance) / mean < UNIFORM_CV;
}

/* Index of the page holding a text offset: the last page starting at or before it. */
function pageOf(pageStarts: number[], offset: number): number {
  let lo = 0;
  let hi = pageStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pageStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/* `N. Title` heading runs (#6063). calibre-style PDFs open a chapter with `7. Title` on a
   line with no blank line around it, so neither the keyword headings nor the bare-numeral
   pass above sees it. A run is an ascending-by-1 chain from 1 of at least MIN_RUN such
   lines; a chain whose median spacing is under MIN_BODY characters (a contents list, or a
   numbered list inside prose: almost no text between its entries) is not chapters and
   stays as it is. Each member becomes
   `Chapter N: Title` on a line of its own, blank lines around it. Returns null when no run
   qualifies. */
function rewriteTitledRuns(lines: string[]): string[] | null {
  const found: Array<{ index: number; value: number; title: string; offset: number }> = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = TITLED_LINE_RE.exec(lines[i]);
    if (m) {
      const title = m[2].trim();
      if (!SENTENCE_END_RE.test(title)) found.push({ index: i, value: Number(m[1]), title, offset });
    }
    offset += lines[i].length + 1;
  }
  const chains: typeof found[] = [];
  let chain: typeof found = [];
  for (const f of found) {
    if (chain.length > 0 && f.value === chain[chain.length - 1].value + 1) chain.push(f);
    else if (f.value === 1) {
      chain = [f];
      chains.push(chain);
    }
  }
  const accepted = new Map<number, { value: number; title: string }>();
  for (const c of chains) {
    if (c.length < MIN_RUN) continue;
    const gaps = c.slice(1).map((m, k) => m.offset - c[k].offset);
    /* The contents list: the same lines with almost no text between them. */
    if (median(gaps) < MIN_BODY) continue;
    for (const m of c) accepted.set(m.index, m);
  }
  if (accepted.size === 0) return null;
  const out: string[] = [];
  lines.forEach((l, i) => {
    const m = accepted.get(i);
    if (m) out.push('', `Chapter ${m.value}: ${m.title}`, '');
    else out.push(l);
  });
  return out;
}

/* pageStarts: the text offset where each page begins (pdf-parse 2 joins pages as
   `${page}\n\n`, so a page's start is the sum of the earlier pages' lengths + 2). */
export function normalizePdfText(
  text: string,
  pageStarts?: number[],
  extractorVersion: number = MANUSCRIPT_EXTRACTOR_VERSION,
): string {
  const lines = text.split('\n');
  if (lines.filter(isNumberedChapterHeading).length >= MIN_RUN) return text;
  /* Extractor version 6 (#6063): `N. Title` runs. Pinned books at 5 keep the text they have. */
  if (extractorVersion >= 6) {
    const titled = rewriteTitledRuns(lines);
    if (titled) return titled.join('\n');
  }

  const offsets: number[] = [];
  let offset = 0;
  for (const l of lines) {
    offsets.push(offset);
    offset += l.length + 1;
  }
  const candidates: NumeralLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = NUMERAL_LINE_RE.exec(lines[i]);
    if (!m) continue;
    if (i > 0 && lines[i - 1].trim() !== '') continue;
    const next = lines[i + 1]?.trim();
    if (next && next.length < MIN_FOLLOWING_LINE) continue;
    candidates.push({ index: i, value: Number(m[1]), offset: offsets[i] });
  }

  const hasBody = (p: NumeralLine, c: NumeralLine): boolean => {
    /* Walks the whitespace-collapsed text from p and stops once it has enough, so the cost
       is about MIN_BODY characters however far apart the two numerals are. */
    const need = MIN_BODY + String(p.value).length;
    let length = 0;
    let space = false;
    for (let i = p.offset; i < c.offset; i++) {
      if (/\s/.test(text[i])) {
        space = length > 0;
        continue;
      }
      if (space) length++;
      space = false;
      if (++length >= need) return true;
    }
    return false;
  };

  /* The best run each candidate can head, as the next member of one. A run goes on with a
     later numeral one higher than its last member, reading the numerals in between as that
     member's own sections (a stray one is let through, a few at most). A numeral that would
     also be the next section (1, 2, 3 ... then 4 after a run of three) is the next member
     only when a restart at 1 follows it, or the run goes on beyond it and a restart comes
     later in the text: an opener with sections of its own, or one followed by more openers.
     (Numerals past the last restart only ever go on as the last chapter's sections.) A run may stop at any member.
     Runs are weighed by the numerals they leave unexplained (those in their gaps, and in the
     next TAIL_WINDOW after their last member, that are neither a section nor a restart),
     fewest first: openers whose sections follow them explain every numeral, while a run
     through some of the sections leaves the next opener unexplained. Of equal costs the
     longer run wins, then one that does not rest on a numeral that could be a section, then
     the earlier. Candidates are read last to first, so a member's own
     best run is known when it is weighed. */
  const lastRestart = candidates.map((c) => c.value).lastIndexOf(1);
  const cost = new Array<number>(candidates.length).fill(0);
  const runLength = new Array<number>(candidates.length).fill(1);
  const nextMember = new Array<number>(candidates.length).fill(-1);
  for (let at = candidates.length - 1; at >= 0; at--) {
    let tail = 0;
    let open = 0;
    for (let j = at + 1; j < candidates.length && j - at <= TAIL_WINDOW; j++) {
      const v = candidates[j].value;
      if (v === open + 1) open = v;
      else if (v === 1) open = 1;
      else tail++;
    }
    cost[at] = tail;
    const want = candidates[at].value + 1;
    let section = 0;
    let stray = 0;
    for (let j = at + 1; j < candidates.length && j - at <= MAX_GAP_NUMERALS; j++) {
      const v = candidates[j].value;
      if (v === want && hasBody(candidates[at], candidates[j])) {
        const asSection = section > 0 && v === section + 1;
        if (!asSection || candidates[j + 1]?.value === 1 || (runLength[j] > 1 && j < lastRestart)) {
          const viaCost = stray + cost[j];
          const longer = runLength[j] + 1 - runLength[at];
          if (viaCost < cost[at] || (viaCost === cost[at] && (longer > 0 || (longer === 0 && !asSection)))) {
            cost[at] = viaCost;
            runLength[at] = runLength[j] + 1;
            nextMember[at] = j;
          }
          if (!asSection) break;
        }
      }
      if (v === section + 1) section = v;
      else if (v === 1) section = 1;
      else if (v < want || ++stray > MAX_STRAY_NUMERALS) break;
    }
  }

  const chains: NumeralLine[][] = [];
  const chainCost = new Map<NumeralLine[], number>();
  candidates.forEach((c, k) => {
    if (c.value !== 1 || runLength[k] < MIN_RUN) return;
    const chain: NumeralLine[] = [];
    for (let at = k; at >= 0; at = nextMember[at]) chain.push(candidates[at]);
    chains.push(chain);
    chainCost.set(chain, cost[k]);
  });
  const gapsOf = (chain: NumeralLine[]) => chain.slice(1).map((c, k) => c.offset - chain[k].offset);
  /* The run that leaves the fewest numerals unexplained first, then the earliest: it is the
     chapters, and a run starting inside it is its sections (or a stitching of them). */
  const medians = new Map(chains.map((chain) => [chain, median(gapsOf(chain))]));
  chains.sort(
    (a, b) => chainCost.get(a)! - chainCost.get(b)! || a[0].offset - b[0].offset || b.length - a.length,
  );

  /* Text-bearing pages before each page, counted once and only when a chain needs them. */
  let textPagesBefore: number[] | undefined;
  /* A running folio is the first line of nearly every page that carries text, so a chain
     is one when its members (all but the last, whose chapter has no end here) open at
     least FOLIO_PAGE_SHARE of the pages from its first member's page to its last's. A page
     counts when it opens with a numeral or holds PLATE_CHARS of text: a plate or a blank
     (a picture with a caption) after each text page leaves a folio a folio; chapters of
     two or more pages, or openers that sit mid-page, fall short. */
  const isFolio = (chain: NumeralLine[], starts: number[]): boolean => {
    if (!textPagesBefore) {
      textPagesBefore = [0];
      for (let p = 0; p < starts.length; p++) {
        const end = p + 1 < starts.length ? starts[p + 1] : text.length;
        let chars = 0;
        for (let i = starts[p]; i < end && chars < PLATE_CHARS; i++) if (!/\s/.test(text[i])) chars++;
        let counts = chars >= PLATE_CHARS;
        if (!counts) {
          let first = starts[p];
          while (first < end && /\s/.test(text[first])) first++;
          let last = first;
          while (last < end && text[last] !== '\n') last++;
          counts = NUMERAL_LINE_RE.test(text.slice(first, last));
        }
        textPagesBefore.push(textPagesBefore[p] + (counts ? 1 : 0));
      }
    }
    const first = pageOf(starts, chain[0].offset);
    const last = pageOf(starts, chain[chain.length - 1].offset);
    const textPages = textPagesBefore[last] - textPagesBefore[first];
    if (textPages === 0) return false;
    let opening = 0;
    for (const c of chain.slice(0, -1)) {
      let at = c.offset - 1;
      const pageStart = starts[pageOf(starts, c.offset)];
      while (at >= pageStart && /\s/.test(text[at])) at--;
      if (at < pageStart) opening++;
    }
    return opening / textPages >= FOLIO_PAGE_SHARE;
  };

  const rewrite = new Map<number, number>();
  const spans: Array<{ start: number; end: number; reach: number; median: number; length: number }> = [];
  for (const chain of chains) {
    const start = chain[0].offset;
    const end = chain[chain.length - 1].offset;
    const gaps = gapsOf(chain);
    const mid = median(gaps);
    /* Inside an accepted run, or starting within a typical chapter past its last opener
       and shorter, much tighter or right after it: that chapter's own sections. */
    if (
      spans.some(
        (s) =>
          (start <= s.end && end >= s.start) ||
          (start <= s.reach &&
            (chain.length < s.length ||
              mid * OPENER_SPACING <= s.median ||
              start - s.end < mid / OPENER_SPACING)),
      )
    ) {
      continue;
    }
    if (isTooTight(gaps)) continue;
    /* Near-constant spacing reads as numbered paragraphs, unless the run holds sections of
       its own (a tighter run inside it): that is chapters of a similar length. */
    if (
      isTooUniform(gaps) &&
      !chains.some(
        (o) => o[0].offset >= start && o[o.length - 1].offset <= end && medians.get(o)! * OPENER_SPACING <= mid,
      )
    ) {
      continue;
    }
    if (pageStarts && pageStarts.length > 0 && isFolio(chain, pageStarts)) continue;
    spans.push({ start, end, reach: end + mid, median: mid, length: chain.length });
    for (const c of chain) rewrite.set(c.index, c.value);
  }

  if (rewrite.size === 0) return text;
  return lines.map((l, i) => (rewrite.has(i) ? `Chapter ${rewrite.get(i)}` : l)).join('\n');
}

export async function parsePdf(
  buffer: Buffer,
  opts: { fileName?: string; extractorVersion: number },
): Promise<ParsedManuscript> {
  /* pdf-parse 2 is class-based: construct with the binary data, pull text +
     the Info dict + outline, then always destroy() to free the pdfjs document.
     Pass a Uint8Array COPY — pdfjs takes ownership of the array (transfers it
     to its worker) — so the caller's `buffer` is never detached. */
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  let text: string;
  let pageStarts: number[];
  let info: unknown;
  let outline: unknown;
  try {
    /* pageJoiner:'' suppresses pdf-parse 2's default '-- N of M --' per-page
       marker, which would otherwise be appended to every page and pollute
       chapter detection (pdf-parse 1 used bare form-feed page breaks). */
    const textResult = await parser.getText({ pageJoiner: '' });
    text = textResult.text;
    /* pdf-parse 2 appends `${page.text}\n\n` per page, so offsets follow from the lengths. */
    pageStarts = [];
    let at = 0;
    for (const p of textResult.pages) {
      pageStarts.push(at);
      at += p.text.length + 2;
    }
    /* getInfo().info is the raw PDF Info dictionary — the same Title/Author
       keys pdf-parse 1 returned as `info`. .outline is the bookmark tree. */
    const infoResult = await parser.getInfo();
    info = infoResult.info;
    outline = infoResult.outline;
  } finally {
    await parser.destroy();
  }
  /* Extractor version 5 (#6046): bare-numeral openers become "Chapter N"; version 6
     (#6063) adds `N. Title` runs. Books pinned below re-read byte-identically, since
     saved offsets index this text. */
  if (opts.extractorVersion >= 5) text = normalizePdfText(text, pageStarts, opts.extractorVersion);
  const parsed = parseText(text, {
    fileName: opts.fileName,
    format: 'plaintext',
    extractorVersion: opts.extractorVersion,
  });
  const meta = info as { Title?: string; Author?: string } | undefined;
  const metaTitle = meta?.Title?.trim();
  const metaAuthor = meta?.Author?.trim();

  /* Outline-based title replacement: only when the count of
     front-matter-filtered top-level outline entries equals the parsed
     chapter count. Mismatches are conservative — we keep parseText
     titles rather than risk labelling chapter 5's audio as "The
     Beginning". */
  const outlineTitles = extractOutlineTitles(outline);
  let chapters = parsed.chapters;
  if (outlineTitles && outlineTitles.length === chapters.length) {
    /* Outline titles come from the manuscript, so the parseText
       `titleSynthesized` flag no longer applies. */
    chapters = chapters.map((c, i) => {
      const { titleSynthesized: _drop, ...rest } = c;
      return { ...rest, title: outlineTitles[i] };
    });
  }

  /* If PDF metadata Title beats the parseText-derived one AND parseText
     hadn't already extracted a series from a title parenthetical, take
     one more pass at the PDF title to support cases like a Calibre-
     produced PDF whose info.Title carries "Title (Series Book N)" but
     whose filename + body lack series hints. */
  let finalTitle = metaTitle || parsed.title;
  let finalSeries = parsed.series;
  let finalSeriesPosition = parsed.seriesPosition;
  let finalSeriesFromTitle = parsed.seriesFromTitle;
  if (!finalSeries && metaTitle) {
    const fromTitle = parseSeriesFromTitle(metaTitle);
    if (fromTitle.series) {
      finalTitle = fromTitle.title;
      finalSeries = fromTitle.series;
      finalSeriesPosition = fromTitle.seriesPosition;
      finalSeriesFromTitle = true;
    }
  }

  return {
    ...parsed,
    chapters,
    format: 'pdf',
    title: finalTitle,
    author: metaAuthor || parsed.author,
    series: finalSeries,
    seriesPosition: finalSeriesPosition,
    seriesFromTitle: finalSeriesFromTitle,
  };
}
