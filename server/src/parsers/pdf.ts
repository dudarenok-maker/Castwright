/* PDF parser — extracts text via pdf-parse, then runs through the text parser
   so chapter detection logic is shared. PDF metadata title takes precedence.
   Audio-tag note: pdf-parse strips all formatting, so only the all-caps
   dialogue heuristic in parseText can introduce `[shouting]` tags from PDFs;
   italic/bold emphasis cues are unrecoverable here.

   Outline note: at extractor version 6 and above (#6074) a PDF whose bookmark
   tree is trustworthy is split at that outline. The chapters are the outline's
   own entries (selectOutlineChapters: front matter dropped, a Part entry replaced
   by its children); each is located in the extracted text (locateOutlineChapters)
   and, when at least OUTLINE_TRUST_RATIO of them are found, its heading line is
   rewritten to `Chapter N: <title>` before parseText, and the bare-numeral
   rewrite (normalizePdfText) is skipped. Otherwise the version-5 path runs
   unchanged. At version 8 and above (#6118) a wrapped heading is found too, and
   further splits are tried over that result: see `overBase` below. Below version 6 the outline only replaces parseText-derived titles
   when the counts match (title-only, top-level entries).

   One pdfjs: pdf-parse 2 bundles its own pdfjs and exposes text, metadata and the
   bookmark tree from a single PDFParse instance. The outline tier also reads page
   destinations through pdfjs-dist (pdf-structure.ts), which is safe only because
   server/package.json pins pdfjs-dist to the exact version pdf-parse depends on,
   so one copy is installed; pdfjs-single-copy.test.ts guards that. Two copies in
   one process share global worker state and crash ("API vN does not match Worker
   vM"). */

import { PDFParse } from 'pdf-parse';
import { parseText, parseSeriesFromTitle, isNumberedChapterHeading, readingNoteCleaner } from './text.js';
import type { ParsedManuscript } from './text.js';
import { isLikelyFrontMatterTitle } from './front-matter.js';
import {
  OUTLINE_TRUST_RATIO,
  TYPO_DEFAULTS,
  type LocatedChapter,
  type OutlinePageEntry,
  detectAnywhereHeadings,
  detectTypoHeadings,
  locateOutlineChapters,
  readPdfStructure,
  restoreOutlineTitles,
  stripOutlineNumberPrefix,
  rewriteLocatedHeadings,
  selectOutlineChapters,
} from './pdf-structure.js';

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
   between neighbours. (A book that restarts at 1, for example per part, gives one run
   per part, each weighed on its own; parts that cannot be told from one stitched run, or
   from the sections of the chapter before them, are not all rewritten.) It is deliberately
   conservative:
   - a line must be a lone number with a blank line before it (a page number
     glued under a paragraph, a list item or a year inside prose is no candidate),
     and must not sit in a column of one- or two-character lines (a vertical text
     extraction or a table of contents);
   - a run whose median spacing is under MIN_MEDIAN_GAP (3,000 characters, about a page of text),
     or whose spacing is near-constant over a long run and holds no sections, looks like
     running page numbers or numbered paragraphs or points and is left alone. Numbered points or
     recipe steps longer than that are indistinguishable from short chapters and are read as such;
   - a run is built from its first 1 outwards: the next member is a later numeral one higher
     (of two that tie, the one that stands apart from its text, then the earlier), and the
     numerals between two members must read as the numbered sections of the first (1, 2,
     3, ...) or be strays: up to MAX_STRAY_NUMERALS other numerals, of any value, are let
     through between two members. A numeral that would also continue such a
     section run is a member only when a restart at 1 follows it (an opener with
     sections of its own); with nothing after it, it is the next section. Sections
     inside chapters therefore stay in their chapters, whatever their number or length;
   - a run that opens past an accepted run's last member, within a typical chapter of it, and
     is shorter, at least OPENER_SPACING times as tightly spaced or starts right after it, is
     that run's sections, not a second set of chapters. Only a run that opens after the other
     can be its sections, so a run lying before an accepted one is never dropped;
   - a run whose numerals are the first line of at least FOLIO_PAGE_SHARE of the
     pages it spans is a running folio drawn first on each page, whatever
     the page length, and is left alone; plates and blanks (a page under PLATE_CHARS
     that does not open with a numeral) are not counted, and chapters of two or more
     pages, mid-page openers or several openers on one page fall short. This needs the
     page boundaries, so it applies only when the caller passes them (parsePdf does);
   - a run stops at a back-matter heading (`Notes`, `Explanatory notes`, `A note on sources`,
     `Sources`, `Endnotes`, `Bibliography`, `Glossary`, `Appendix`, `Afterword`: a short title
     line without sentence punctuation, see isBackMatterHeading): a numeral past one is a note
     or an appendix section, not a chapter. The first line under a numeral that belongs to any
     run found (chapters, sections, notes, a running folio's page numbers, a refused run) is that
     numeral's title, not a heading (a page number that belongs to no run does not make it a
     title), no run that opens
     past the start of a run that a heading cut is the book's first, and a run refused as
     near-constant spacing stays refused when a heading cuts it, and so does one refused as too tight, unless
     the numerals between the heading and the run's next member count 1, 2 ... from the last 1 there up to that
     member (short notes grouped behind the heading made the uncut run tight, not the chapters). A heading-shaped line in a
     chapter's body in chapter 1 or 2 leaves the book unread; in a later chapter the chapters
     before it are rewritten and the rest stay bare. Back matter that is the book's only numbered
     run, or word-titled chapters with numbered sections, are not told apart from chapters (see
     the write-up);
   - of the runs taken, in text order, only the first is kept, and a later one that restarts at 1
     (a second part, numbered notes, an appendix, notes per chapter) only when a `Part N` / `Book N` /
     `Volume N` line stands within two lines above its 1 and no Notes / Appendix heading comes before
     it. Whichever of two untitled runs is the wrong one, rewriting both can be further from the truth
     than the unrewritten import, and an untitled part cannot be told from notes (nor an introduction's
     sections from the chapters after them); a dropped run is an under-split, never worse than not
     rewriting. A run too tight to be chapters (under MIN_MEDIAN_GAP, a short book) is not rewritten but
     still counts: a run between two of its openers, or opening as its last chapter's sections, or with
     almost twice its members after it, is dropped too, since read alone it would be the book's only run. */
const MIN_RUN = 3;
const MIN_BODY = 200;
const MIN_MEDIAN_GAP = 3000;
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
/* A back-matter heading is a short title line without sentence punctuation: one of these words
   leading it (`Notes on the text`, `A note on sources`, `Appendix: tables`), or `notes` ending it
   (`Explanatory notes`, `Translator's Notes`, `Chapter Notes`), in any case. A line of prose is
   not one: it is long, or it carries a full stop, a question or an exclamation mark. The
   matcher is generous because a cut at a heading mostly under-splits (see the cut below), and
   a title word that reads as a heading (`Field Notes`) is then a missed split, not an invented one. */
const BACK_MATTER_LEAD_RE =
  /^(?:an?\s+)?(?:notes?|endnotes?|end notes?|footnotes?|appendix|appendices|bibliography|references|glossary|sources|afterword)\b/i;
const BACK_MATTER_TAIL_RE = /\bnotes$/i;
const HEADING_MAX_CHARS = 50;
const HEADING_MAX_WORDS = 7;
function isBackMatterHeading(raw: string): boolean {
  const line = raw.trim();
  if (line.length === 0 || line.length > HEADING_MAX_CHARS || /[.!?]/.test(line)) return false;
  if (!BACK_MATTER_LEAD_RE.test(line) && !BACK_MATTER_TAIL_RE.test(line)) return false;
  return line.split(/\s+/).length <= HEADING_MAX_WORDS;
}
const DIVIDER_LINE_RE = /^(part|book|volume)\s+(\d{1,2}|[ivxl]{1,6}|one|two|three|four|five|six|seven|eight|nine|ten)\b/i;

interface NumeralLine {
  index: number;
  value: number;
  offset: number;
  /* the line after it is blank: an opener stands apart, a page-top numeral is glued to its text */
  apart: boolean;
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

/* pageStarts: the text offset where each page begins (pdf-parse 2 joins pages as
   `${page}\n\n`, so a page's start is the sum of the earlier pages' lengths + 2). */
export function normalizePdfText(text: string, pageStarts?: number[]): string {
  const lines = text.split('\n');
  if (lines.filter(isNumberedChapterHeading).length >= MIN_RUN) return text;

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
    candidates.push({ index: i, value: Number(m[1]), offset: offsets[i], apart: !next });
  }

  /* The lines that head the back matter. A heading-shaped line that is the first line under a
     numeral of a run is that numeral's title (`7`, then `Field Notes`; a chapter's own section `2`,
     then `Sources`), not back matter. A numeral that is a member of no run (a page number that the
     runs found do not take in, `16`, then `Notes`) does not make it a title, so `titleUnder` keeps which
     numeral stands above each heading and the cut and the back-matter check ask whether it belongs to a run. */
  const numeralAt = new Set(candidates.map((c) => c.index));
  const backMatter = new Set<number>();
  const titleUnder = new Map<number, number>();
  lines.forEach((l, i) => {
    if (!isBackMatterHeading(l)) return;
    let above = i - 1;
    while (above >= 0 && lines[above].trim() === '') above--;
    backMatter.add(i);
    if (numeralAt.has(above)) titleUnder.set(i, above);
  });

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
     (Numerals past the last restart only ever go on as the last chapter's sections; a restart behind
     the first back-matter heading after the first numeral 1 is not counted, or a last chapter's
     sections would read on as chapters whenever notes follow. A back-matter-shaped line before
     chapter 1, a note on sources or a contents line, is no such heading, unless the next
     non-blank line under it is a numeral 1: that is a heading in front of numbered notes.) A run may stop at any member.
     Runs are weighed by the numerals they leave unexplained (those in their gaps, and in the
     next TAIL_WINDOW after their last member, that are neither a section nor a restart),
     fewest first: openers whose sections follow them explain every numeral, while a run
     through some of the sections leaves the next opener unexplained. Of equal costs the
     longer run wins, then one that does not rest on a numeral that could be a section, then
     one that stands apart from its text, then the earlier. Candidates are read last to first, so a member's own
     best run is known when it is weighed. */
  const firstOne = candidates.find((c) => c.value === 1)?.index ?? lines.length;
  const headsOne = (i: number): boolean => {
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    return candidates.some((c) => c.index === j && c.value === 1);
  };
  const firstBack = lines.findIndex((_, i) => (i > firstOne || headsOne(i)) && backMatter.has(i) && !titleUnder.has(i));
  const lastRestart = candidates.map((c) => (firstBack < 0 || c.index < firstBack ? c.value : 0)).lastIndexOf(1);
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
    let viaSection = false;
    for (let j = at + 1; j < candidates.length && j - at <= MAX_GAP_NUMERALS; j++) {
      const v = candidates[j].value;
      if (v === want && hasBody(candidates[at], candidates[j])) {
        const asSection = section > 0 && v === section + 1;
        if (!asSection || candidates[j + 1]?.value === 1 || (runLength[j] > 1 && j < lastRestart)) {
          const viaCost = stray + cost[j];
          const longer = runLength[j] + 1 - runLength[at];
          /* Of two numerals that tie, one that does not rest on a section wins, then one that
             stands apart from its text, then the earlier. */
          const better =
            longer === 0 &&
            ((viaSection && !asSection) ||
              (viaSection === asSection && candidates[j].apart && !candidates[nextMember[at]].apart));
          if (viaCost < cost[at] || (viaCost === cost[at] && (longer > 0 || better))) {
            cost[at] = viaCost;
            runLength[at] = runLength[j] + 1;
            nextMember[at] = j;
            viaSection = asSection;
          }
        }
      }
      if (v === section + 1) section = v;
      else if (v === 1) section = 1;
      else if (++stray > MAX_STRAY_NUMERALS) break;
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
  interface Span {
    chain: NumeralLine[];
    start: number;
    end: number;
    reach: number;
    median: number;
    length: number;
  }
  const spans: Span[] = [];
  const refused: Span[] = [];
  /* Whether the run `after`, which opens past the last opener of `of`, is that run's own
     sections: it starts within a typical chapter of it and is shorter, much tighter or
     starts right after it (within half of its own spacing). Only a run that opens after the
     other can be its sections, so a run lying before an accepted one is never dropped. */
  const isSectionsOf = (after: Span, of: Span): boolean =>
    after.start > of.end &&
    after.start <= of.reach &&
    (after.length < of.length ||
      after.median * OPENER_SPACING <= of.median ||
      after.start - of.end < after.median / OPENER_SPACING);
  /* Where the first run that a heading cut opens. A cut can erase a run (one or two members left),
     and a heading-shaped line in a chapter's body (`Field Notes`) is then no back matter at all:
     the numbered notes or appendix behind a real heading, or a chapter's own sections, must not
     become the book's chapters in its place, so no run that opens past this point is the first
     one kept. A cut keeps the run's members before the heading, so a cut run is read only
     if its whole passes the refusals: one refused as near-constant spacing or as too tight is
     refused whole, not only in its cut part, which can pass those rules on its own. */
  let cutRunStart = Infinity;
  /* Near-constant spacing reads as numbered paragraphs, unless the run holds sections of its
     own (a tighter run inside it): that is chapters of a similar length. */
  const isRefusedAsUniform = (chain: NumeralLine[]): boolean => {
    const gaps = gapsOf(chain);
    const mid = median(gaps);
    const start = chain[0].offset;
    const end = chain[chain.length - 1].offset;
    return (
      isTooUniform(gaps) &&
      !chains.some(
        (o) => o[0].offset >= start && o[o.length - 1].offset <= end && medians.get(o)! * OPENER_SPACING <= mid,
      )
    );
  };
  /* The numerals of every run, whichever is cut or kept: a heading under one of them is that
     section's or chapter's title. */
  const inAnyRun = new Set(chains.flatMap((chain) => chain.map((c) => c.index)));
  for (const whole of chains) {
    /* A run stops at a back-matter heading: a numeral past it is a note or an appendix
       section, not a chapter, however well it fits on the run. */
    let cut = whole.length;
    /* the heading line that cut it */
    let cutLine = -1;
    for (let i = whole[0].index + 1; i < whole[cut - 1].index; i++) {
      if (!backMatter.has(i)) continue;
      if (titleUnder.has(i) && inAnyRun.has(titleUnder.get(i)!)) continue;
      cutRunStart = Math.min(cutRunStart, whole[0].index);
      cut = whole.findIndex((c) => c.index > i);
      cutLine = i;
      break;
    }
    if (cut < MIN_RUN) continue;
    /* A heading that cut the run must not lift the refusals of the whole run (near-constant spacing,
       median gap under MIN_MEDIAN_GAP): numbered points with a notes-shaped line in one of them stay
       unrewritten, however long the points before the line are. */
    /* Short notes grouped per chapter pull the uncut run's median gap under the bar: when a restart at 1
       lies between the heading and the run's next member, and the numerals from it count 1, 2 ... up to
       that member (which carries on the count), what lies past the heading is a later numbered run
       (notes), not chapters, and the chapters before it are tested on their own. A short numbered list
       that ends before the member is not that restart. */
    let throughRestart = false;
    if (cut < whole.length) {
      const between = candidates.filter((c) => c.index > cutLine && c.index < whole[cut].index);
      const from = between.map((c) => c.value).lastIndexOf(1);
      throughRestart =
        from >= 0 && between.slice(from).every((c, q) => c.value === q + 1) && between.length - from === whole[cut].value - 1;
    }
    if (cut < whole.length && (isRefusedAsUniform(whole) || (!throughRestart && isTooTight(gapsOf(whole))))) continue;
    const chain = whole.slice(0, cut);
    const start = chain[0].offset;
    const end = chain[chain.length - 1].offset;
    const gaps = gapsOf(chain);
    const mid = median(gaps);
    const span: Span = { chain, start, end, reach: end + mid, median: mid, length: chain.length };
    /* Inside an accepted run, or its sections: not a second set of chapters. */
    if (spans.some((s) => (start <= s.end && end >= s.start) || isSectionsOf(span, s))) continue;
    if (isTooTight(gaps)) {
      /* Too tight to trust as chapters, yet a run of chapters all the same (a short book): what
         it holds or follows is not read as chapters on its own, below. A running folio is not. */
      if (!(pageStarts && pageStarts.length > 0 && isFolio(chain, pageStarts))) refused.push(span);
      continue;
    }
    /* Near-constant spacing reads as numbered paragraphs (see isRefusedAsUniform). */
    if (isRefusedAsUniform(chain)) continue;
    if (pageStarts && pageStarts.length > 0 && isFolio(chain, pageStarts)) continue;
    spans.push(span);
  }
  /* Of the runs taken, only the first, and any run with a `Part N` / `Book N` divider right
     above its 1 (and no Notes / Appendix heading before it), are kept. A run that restarts at
     1 after the first (a second part, numbered notes, an appendix, notes per chapter) cannot
     be told from the book's real chapters when it has no divider, and whichever of two runs
     is the wrong one, rewriting both puts the count further from the truth than the
     unrewritten import is, in one reading or the other. A dropped run is an under-split,
     never worse than not rewriting. A run too tight to be chapters (a short book) still
     stands for chapters: a run between two of its openers, or opening as its last chapter's
     sections, is dropped, and so is a run with no divider that has almost twice its members
     (read alone, a short last chapter's long sections, or notes, would be the book's only run
     and the count would pass twice the chapters). */
  spans.sort((a, b) => a.start - b.start);
  const hasDivider = (s: Span): boolean => {
    let seen = 0;
    for (let i = s.chain[0].index - 1; i >= 0 && seen < 2; i--) {
      if (lines[i].trim() === '') continue;
      if (DIVIDER_LINE_RE.test(lines[i].trim())) return true;
      seen++;
    }
    return false;
  };
  /* The numerals of the kept runs: a heading under one of them is a chapter's title. */
  const keptAt = new Set<number>();
  /* A divider inside a Notes / Appendix section groups the notes, not the chapters. */
  const afterBackMatter = (s: Span, from: Span): boolean => {
    for (let i = from.chain[0].index; i < s.chain[0].index; i++) {
      if (backMatter.has(i) && !(titleUnder.has(i) && keptAt.has(titleUnder.get(i)!))) return true;
    }
    return false;
  };
  /* Whether `s` lies between two openers of `r`: the sections of one of its chapters. */
  const insideOneGap = (s: Span, r: Span): boolean =>
    r.chain.some((c, k) => k + 1 < r.chain.length && c.offset < s.start && s.end < r.chain[k + 1].offset);
  const kept: Span[] = [];
  for (const s of spans) {
    if (
      refused.some(
        (r) =>
          !hasDivider(s) &&
          (insideOneGap(s, r) || isSectionsOf(s, r) || (r.end < s.start && s.length + 1 >= 2 * r.length)),
      )
    ) {
      continue;
    }
    if (kept.length === 0 && s.chain[0].index > cutRunStart) continue;
    if (kept.length > 0 && !(hasDivider(s) && !afterBackMatter(s, kept[0]))) continue;
    kept.push(s);
    for (const c of s.chain) {
      rewrite.set(c.index, c.value);
      keptAt.add(c.index);
    }
  }

  if (rewrite.size === 0) return text;
  return lines.map((l, i) => (rewrite.has(i) ? `Chapter ${rewrite.get(i)}` : l)).join('\n');
}

/* A heading that is only a numeral: arabic or roman. */
const BARE_NUMERAL_RE = /^(?:\d{1,4}|[IVXLCDM]{1,8})\.?$/;

/* Titles are compared on letters and digits only (#6118). */
const titleKey = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/* Rule C must keep a base split of 4+ chapters: at least half of its titles are among the headings rule C found. */
const keptShare = (base: Array<{ title: string }>, heads: Array<{ text: string }>): number => {
  const found = heads.map((h) => titleKey(h.text)).filter(Boolean);
  const same = (a: string, b: string) => a.endsWith(b) || b.endsWith(a);
  return base.filter((c) => titleKey(c.title) && found.some((h) => same(h, titleKey(c.title)))).length / base.length;
};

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
  /* Extractor version 5 (#6046): bare-numeral openers become "Chapter N". Books
     pinned to 1-4 re-read byte-identically, since saved offsets index this text. */
  /* Extractor version 6 (#6074): a trusted outline drives the chapter split. Books
     pinned to 1-5 re-read byte-identically. */
  /* Extractor version 7 (#6088): with no usable outline, chapter-level typographic headings
     drive the split, kept only when they add more than `bandChapters` chapters. */
  let selectedLocated: LocatedChapter[] | null = null;
  let locatedFrom = '';
  let typoText: string | null = null;
  let typoLocated: LocatedChapter[] | null = null;
  /* Extractor version 8 (#6118): wrapped headings, numbered bookmarks and mid-page headings. */
  const v8 = opts.extractorVersion >= 8;
  let structure: Awaited<ReturnType<typeof readPdfStructure>> | null = null;
  if (opts.extractorVersion >= 6) {
    /* The structural tiers are an upgrade, never a requirement: a PDF pdfjs cannot open as a
       second reader falls through to the version-5 path. One loaded document serves both the
       outline and the typography; typography is read only when the outline did not apply. */
    const outlineApplies = (entries: OutlinePageEntry[] | null): boolean => {
      if (!entries) return false;
      const selected = selectOutlineChapters(entries);
      return selected.length >= 2 && locateOutlineChapters(selected, text, pageStarts).ratio >= OUTLINE_TRUST_RATIO;
    };
    const wantTypography = opts.extractorVersion >= 7;
    structure = await readPdfStructure(
      new Uint8Array(buffer),
      (e) => wantTypography && !outlineApplies(e),
    ).catch(() => null);
    if (structure) {
      if (structure.outline) {
        const selected = selectOutlineChapters(structure.outline);
        const { located, ratio } = locateOutlineChapters(selected, text, pageStarts);
        if (selected.length >= 2 && ratio >= OUTLINE_TRUST_RATIO) {
          locatedFrom = text;
          /* The outline is used as is; at version 8 a wrapped heading is found too, unless a late
             wrapped match moves the cursor past a heading, which is then lost or found on a later
             line. An entry may move off a line the wrapped pass reads as a contents row (a wrapped
             row hides that list from the strict pass), or else only from a prefix line the cursor
             has not passed, and only to a wrapped heading. */
          let used = located;
          if (v8) {
            const joined = locateOutlineChapters(selected, text, pageStarts, { joinWrapped: true });
            const holds = (l: LocatedChapter): boolean => {
              const at = joined.located.findIndex((j) => j.index === l.index);
              const j = joined.located[at];
              if (j === undefined) return false;
              if (j.lineStart === l.lineStart || joined.isContentsRow(l.lineStart)) return true;
              const passed = (joined.located[at - 1]?.lineEnd ?? -1) >= l.lineStart;
              return j.wrapped === true && l.prefix === true && !passed;
            };
            if (located.every(holds)) used = joined.located;
          }
          text = rewriteLocatedHeadings(text, used);
          selectedLocated = used;
        }
      }
      if (selectedLocated === null && wantTypography && structure.typography) {
        try {
          /* A heading that is only a numeral ("1", "IV") is left to the numeral heuristic, which also
             takes the title line under it; read here it would leave the chapter titled "1". */
          const headings = detectTypoHeadings(structure.typography, TYPO_DEFAULTS).filter(
            (h) => !BARE_NUMERAL_RE.test(h.text.trim()),
          );
          if (headings.length >= 2) {
            /* The outline's own selection applies: front and back matter (Notes, Contents) is not a
               chapter, and a Part heading over two or more children is replaced by them. */
            const entries = selectOutlineChapters(
              headings.map((h) => ({ title: h.text, pageIndex: h.pageIndex, children: [] })),
            );
            const { located, ratio } = locateOutlineChapters(entries, text, pageStarts, { joinWrapped: v8 });
            if (entries.length >= 2 && ratio >= OUTLINE_TRUST_RATIO) {
              typoText = rewriteLocatedHeadings(text, located);
              typoLocated = located;
            }
          }
        } catch {
          /* the typography read failed: the tier declines */
        }
      }
    }
  }
  /* parseText plus the title step, for one candidate text. */
  const assemble = (t: string, located: LocatedChapter[] | null, from: string) => {
    const parsedText = parseText(t, {
      fileName: opts.fileName,
      format: 'plaintext',
      extractorVersion: opts.extractorVersion,
    });
    /* Outline-based title replacement: only when the count of
       front-matter-filtered top-level outline entries equals the parsed
       chapter count. Mismatches are conservative — we keep parseText
       titles rather than risk labelling chapter 5's audio as "The
       Beginning". */
    let chs = parsedText.chapters;
    const clean = readingNoteCleaner(t, opts.extractorVersion);
    /* The titles as the text gives them: what rule C's half-of-the-titles check compares. */
    let own = chs;
    if (located) {
      /* The located titles go back by the heading each chapter came from, not by
         position: parseText drops a body-less heading and adds a preamble chapter. */
      chs = own = restoreOutlineTitles(chs, from, located, clean);
    } else {
      const outlineTitles = extractOutlineTitles(outline);
      if (outlineTitles && outlineTitles.length === chs.length) {
        /* Outline titles come from the manuscript, so the parseText
           `titleSynthesized` flag no longer applies. */
        chs = chs.map((c, i) => {
          const { titleSynthesized: _drop, ...rest } = c;
          return { ...rest, title: clean(outlineTitles[i]) };
        });
      }
    }
    return { parsed: parsedText, chapters: chs, own };
  };
  type Assembled = ReturnType<typeof assemble>;
  /* The version-8 candidates, over the version-7 result `base`. Only reached when the outline was not
     trusted as is, so `text` is still the extracted text. */
  const overBase = (base: Assembled): Assembled => {
    if (!structure) return base;
    const { outline: entries, typography } = structure;
    /* One candidate split at `from`'s entries, rule B on; null when it is not trusted. */
    const viaEntries = (from: OutlinePageEntry[]): Assembled | null => {
      const selected = selectOutlineChapters(from);
      const { located, ratio } = locateOutlineChapters(selected, text, pageStarts, { joinWrapped: true });
      if (selected.length < 2 || ratio < OUTLINE_TRUST_RATIO) return null;
      return assemble(rewriteLocatedHeadings(text, located), located, text);
    };
    const more = (a: Assembled | null): a is Assembled =>
      a !== null && a.chapters.length > base.chapters.length + TYPO_DEFAULTS.bandChapters;
    /* An outline trusted only with rule B: used when it gives at least as many chapters as the base. */
    const joined = entries ? viaEntries(entries) : null;
    if (joined && joined.chapters.length >= base.chapters.length) return joined;
    /* Rule A: one leading number stripped from every bookmark title. */
    const stripped = entries ? viaEntries(stripOutlineNumberPrefix(entries)) : null;
    if (more(stripped)) return stripped;
    /* Rule C: headings anywhere on the page. */
    if (!typography) return base;
    try {
      const heads = detectAnywhereHeadings(typography, TYPO_DEFAULTS);
      const usable = heads.filter((h) => !BARE_NUMERAL_RE.test(h.text.trim()));
      if (usable.length < 2) return base;
      /* The base titles are cleaned by parseText, so the headings are too before they are compared. */
      const clean = readingNoteCleaner(text, opts.extractorVersion);
      const anywhere = viaEntries(usable.map((h) => ({ title: h.text, pageIndex: h.pageIndex, children: [] })));
      if (!more(anywhere)) return base;
      return base.chapters.length > 3 && keptShare(base.own, heads.map((h) => ({ text: clean(h.text) }))) < 0.5 ? base : anywhere;
    } catch {
      /* the typography read failed: the rule declines */
      return base;
    }
  };
  let assembled;
  if (selectedLocated !== null) {
    assembled = assemble(text, selectedLocated, locatedFrom);
  } else {
    const plain = assemble(opts.extractorVersion >= 5 ? normalizePdfText(text, pageStarts) : text, null, '');
    assembled = plain;
    if (typoText !== null && typoLocated !== null) {
      const typo = assemble(typoText, typoLocated, text);
      /* Within the band the non-typography result stands, text and titles included. So it does
         whenever typography finds no more chapters than it: the tier only ever adds chapters. */
      if (
        Math.abs(typo.chapters.length - plain.chapters.length) > TYPO_DEFAULTS.bandChapters &&
        typo.chapters.length > plain.chapters.length
      )
        assembled = typo;
    }
    if (v8) assembled = overBase(assembled);
  }
  const { parsed, chapters } = assembled;
  const meta = info as { Title?: string; Author?: string } | undefined;
  const metaTitle = meta?.Title?.trim();
  const metaAuthor = meta?.Author?.trim();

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
