/* MOBI / AZW3 (KF8) parser via @lingo-reader/mobi-parser. Mirrors the EPUB
   parser shape: spine entries → HTML body → stripHtml + audio tags → ChapterHint[].

   Two file flavors handled:
   - `.mobi` (legacy Mobipocket / PalmDOC) — `initMobiFile`. Dual-format MOBI
     files that also contain a KF8 section have their legacy section
     extracted; the KF8 boundary record is ignored. Text content is usually
     identical between the two so this is a safe default.
   - `.azw3` (KF8) — `initKf8File`. The modern Amazon Kindle format.

   DRM detection runs FIRST, before invoking the parser. The PalmDOC header
   carries an "Encryption Type" byte at offset 0x0C inside the first record
   payload. Non-zero values (1 = old Mobipocket DRM, 2 = Mobipocket/Kindle
   DRM, including all Kindle-Store purchases) throw DrmProtectedError which
   the route layer maps to 415. We cannot legally decrypt these.

   A library failure on unreadable bytes (e.g. a zero-filled file) is mapped to
   UnusableMediaError, so the routes answer 415 instead of a generic 500. */

import { initMobiFile, initKf8File } from '@lingo-reader/mobi-parser';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChapterHint } from '../store/manuscripts.js';
import type { ParsedManuscript } from './text.js';
import { parseFilenameMetadata, parseSeriesFromTitle } from './text.js';
import { tagExcitedDialog, tagHesitantDialog, tagShoutingDialog } from './audio-tags.js';
import {
  stripHtml,
  extractFirstHeading,
  stripTitleHeading,
  stripRubyReadings,
  labelWithoutReadings,
  GENERIC_NCX_RE,
} from './html-utils.js';
import { isLikelyFrontMatterTitle } from './front-matter.js';
import { UnusableMediaError } from './errors.js';
import { ensureMobiLibraryTolerant } from './mobi-library-patch.js';

/* Thrown when the MOBI / AZW3 file is DRM-protected. Both upload routes map
   this to HTTP 415: `/api/import` with a `{ error: 'drm_protected', message }`
   body (so the frontend can surface a specific "Convert with Calibre first"
   prompt), `/api/manuscripts` via the shared UnusableMediaError base. */
export class DrmProtectedError extends UnusableMediaError {
  constructor(message: string) {
    super(message);
    this.name = 'DrmProtectedError';
  }
}

/* Read the PalmDOC encryption byte. PDB header is 78 bytes; record 0
   offset is at byte 78 (u32 big-endian). Encryption type sits at
   record0Offset + 0x0C (u16 big-endian).

   Returns 0 (no encryption) on any unexpected shape rather than throwing —
   a genuinely malformed file is refused later, when a library failure is
   mapped to UnusableMediaError. We only want this check to FIRE on the specific
   case of "file is structurally a MOBI but flagged DRM". */
function readMobiEncryptionType(buffer: Buffer): number {
  if (buffer.length < 78 + 4 + 0x0E) return 0;
  const record0Offset = buffer.readUInt32BE(78);
  if (record0Offset + 0x0E > buffer.length) return 0;
  return buffer.readUInt16BE(record0Offset + 0x0C);
}

/* Resolve a chapter id to its TOC label. The library's spine entries
   carry only an `id` (no title); the TOC carries `label` + `href` where
   the `href` is the chapter id or a fragment inside it (e.g. `chap1` or
   `chap1#section`). Walk the TOC recursively and match the leading
   chapter id segment. Legacy `filepos:N` hrefs are resolved separately, from
   extractor version 4 (see buildFileposLabelMap). */
interface TocItem {
  label: string;
  href: string;
  children?: TocItem[];
}
function buildTocLabelMap(toc: TocItem[]): Map<string, string> {
  const map = new Map<string, string>();
  function walk(items: TocItem[]): void {
    for (const item of items) {
      if (item.href && item.label) {
        // Strip any anchor fragment so `chap1#section` maps to `chap1`.
        const id = item.href.split('#')[0]?.split('/').pop() ?? '';
        if (id && !map.has(id)) map.set(id, item.label.trim());
      }
      if (item.children?.length) walk(item.children);
    }
  }
  walk(toc);
  return map;
}

/* Legacy MOBI TOC entries are keyed by byte offset (`filepos:N`) while spine ids
   are '0', '1', ...; join them: each filepos lands in the spine chapter that
   contains it (`end > p`; the last chapter has no `end` and is open-ended).
   Same walk order and first-entry-wins rule as buildTocLabelMap. #5734. */
function buildFileposLabelMap(
  toc: TocItem[],
  spine: Array<{ id: string; end?: number }>,
): Map<string, string> {
  const map = new Map<string, string>();
  function walk(items: TocItem[]): void {
    for (const item of items) {
      const m = /^filepos:(\d+)$/.exec(item.href ?? '');
      const label = item.label?.replace(/\s+/g, ' ').trim();
      if (m && label) {
        const p = Number(m[1]);
        const target = spine.find((s) => s.end === undefined || s.end > p);
        if (target && !map.has(target.id)) map.set(target.id, label);
      }
      if (item.children?.length) walk(item.children);
    }
  }
  walk(toc);
  return map;
}

/* Shapes of legacy MOBI TOC label that are not chapter titles (#6733). */
const TOC_LABEL_MAX_CODE_POINTS = 100;
/* A label that starts `Глава 4` or `Part XI` may be longer: real books have such
   titles. The limit still drops a whole paragraph that starts that way. */
const NUMBERED_LABEL_MAX_CODE_POINTS = 200;
const CHAPTER_WORD_RE = /^(?:глава|chapter|часть|part)\s+/iu;
/* Upper-case Roman only, so `Part did` is not numbered. A lookahead, not `\b`,
   which does not see a Cyrillic letter. */
const CHAPTER_NUMBER_RE = /^(?:\d+|[IVXLCDM]+)(?![\p{L}\p{N}])/u;
const CONTENTS_LABEL_RE = /^(?:contents|table of contents|содержание|оглавление)[:.]?$/iu;
const URL_PREFIX_RE = /^(?:https?:\/\/|www\.)/i;
/* Lower-case ASCII only, so `1.2.Prologue` and `J.R.R.Tolkien` stay titles. */
const BARE_DOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,}\/?$/;
const FOOTNOTE_MARK_RE = /^\[[1-9]\d{0,3}\]$/;
/* Not `— 1 —`: a title set between dashes ends in a spaced dash. */
const DIALOGUE_LINE_RE = /^[-–—]\s(?!.*\s[-–—]$)/;
const BARE_GENERIC_WORD_RE = /^(?:chapter|глава)$/iu;

/** Whether a legacy MOBI TOC label looks like a chapter title (#6733). The
    trimmed label is rejected when it is:
    - empty;
    - too long: over 100 code points, or over 200 when it starts with a chapter
      word (глава, chapter, часть, part, any case) and a number (digits or an
      upper-case Roman numeral);
    - a contents label (Contents, Table of Contents, Содержание, Оглавление),
      with or without a trailing `:` or `.`;
    - a URL: an http(s):// or www. prefix, or a lower-case bare domain of three
      or more dot-separated parts ending in letters;
    - a footnote mark, `[1]` to `[9999]` (a bare number stays a title);
    - a line of dialogue: a leading dash followed by whitespace, unless the
      label also ends in a spaced dash;
    - a bare generic word: `chapter` or `глава` with no number. */
export function isTitleLikeTocLabel(label: string): boolean {
  const text = label.trim();
  if (!text) return false;
  const word = CHAPTER_WORD_RE.exec(text);
  const numbered = word !== null && CHAPTER_NUMBER_RE.test(text.slice(word[0].length));
  const limit = numbered ? NUMBERED_LABEL_MAX_CODE_POINTS : TOC_LABEL_MAX_CODE_POINTS;
  if ([...text].length > limit) return false;
  return ![
    CONTENTS_LABEL_RE,
    URL_PREFIX_RE,
    BARE_DOMAIN_RE,
    FOOTNOTE_MARK_RE,
    DIALOGUE_LINE_RE,
    BARE_GENERIC_WORD_RE,
  ].some((re) => re.test(text));
}

/** Resolve a MOBI chapter title from its TOC label and the body's first
    heading (rules mirror the EPUB parser's mergeChapterTitle). `synthesized`
    is true only for the made-up "Chapter N" fallback. */
export function resolveMobiChapterTitle(
  tocTitle: string,
  bodyHeading: string | null,
  oneBasedIndex: number,
): { title: string; synthesized: boolean } {
  if (!tocTitle) {
    return bodyHeading
      ? { title: bodyHeading, synthesized: false }
      : { title: `Chapter ${oneBasedIndex}`, synthesized: true };
  }
  if (GENERIC_NCX_RE.test(tocTitle) && bodyHeading && !GENERIC_NCX_RE.test(bodyHeading)) {
    return { title: `${tocTitle} — ${bodyHeading}`, synthesized: false };
  }
  return { title: tocTitle, synthesized: false };
}

interface MobiLikeParser {
  getMetadata(): {
    title?: string;
    author?: string[];
    publisher?: string;
    language?: string;
    description?: string;
  };
  getSpine(): Array<{ id: string; end?: number }>;
  getToc(): TocItem[];
  loadChapter(id: string): { html: string } | undefined;
  destroy(): void;
}

const MALFORMED_MOBI_MESSAGE = 'This MOBI/AZW3 file could not be read: the file appears to be malformed.';

/* Run one library call on untrusted bytes. A failure it throws becomes an
   UnusableMediaError (415) with a fixed, path-free sentence; the raw error is
   logged only. Already-typed errors and Node fs errors (string code, e.g.
   ENOSPC writing resources) pass through unchanged. Wrap ONLY library calls: a
   throw from our own code is a real bug and must stay a 500. */
function guardLibrary<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw mapLibraryError(err);
  }
}

async function guardLibraryAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw mapLibraryError(err);
  }
}

function mapLibraryError(err: unknown): unknown {
  if (err instanceof UnusableMediaError) return err;
  if (typeof (err as { code?: unknown } | null)?.code === 'string') return err;
  console.error('[mobi] library rejected the file', err);
  return new UnusableMediaError(MALFORMED_MOBI_MESSAGE);
}

export async function parseMobi(
  buffer: Buffer,
  opts: { fileName?: string; extractorVersion: number; scratchDir?: string },
): Promise<ParsedManuscript> {
  /* DRM guard. Runs before any parser library call so we can surface a
     specific actionable error message. */
  const encryption = readMobiEncryptionType(buffer);
  if (encryption !== 0) {
    throw new DrmProtectedError(
      'This file is DRM-protected (likely a Kindle Store purchase). ' +
        'Convert it with Calibre to a non-DRM format first, or use a different source.',
    );
  }

  /* AZW3 extension → KF8 init. Plain .mobi (and unknown extensions that
     fall through here) → legacy MOBI init. Dual-format .mobi files
     extract their legacy section, which is fine for our text-only
     analysis use case. */
  const ext = opts.fileName?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const useKf8 = ext === 'azw3';

  /* The library writes any extracted image resources to disk. We don't
     need the images, but we want them landing in a temp dir we can clean
     up, not in the cwd's `./images`. */
  const resourceDir = await mkdtemp(join(opts.scratchDir ?? tmpdir(), 'mobi-resources-'));
  let parser: MobiLikeParser | null = null;
  try {
    if (!useKf8) await ensureMobiLibraryTolerant(resourceDir);
    const data = new Uint8Array(buffer);
    parser = (await guardLibraryAsync<unknown>(() =>
      useKf8 ? initKf8File(data, resourceDir) : initMobiFile(data, resourceDir),
    )) as unknown as MobiLikeParser;

    const lib = parser;
    const meta = guardLibrary(() => lib.getMetadata());
    const headerTitle = (meta.title ?? '').trim();
    const headerAuthor =
      Array.isArray(meta.author) && meta.author[0] ? meta.author[0].trim() : null;

    const toc = guardLibrary(() => lib.getToc()) ?? [];
    const tocLabels = buildTocLabelMap(toc);
    const spine = guardLibrary(() => lib.getSpine());
    /* #5734, owner decision (a): legacy filepos TOC titles ship behind extractor
       version 4, so books stamped 1-3 keep re-reading with today's titles. An
       entry that already matched by id keeps winning. From version 13 (#6733) a
       filepos label that does not look like a title is dropped, after the
       first-entry-wins choice: the chapter gets no label, so it reads as in v3,
       and a dropped front-matter label marks it (`frontMatterLabel`). */
    /* Chapters whose dropped label reads as front matter. As at version 12, a story
       chapter sharing that part of the file with such a label is left out too. */
    const frontMatterLabels = new Set<string>();
    if (opts.extractorVersion >= 4) {
      for (const [id, label] of buildFileposLabelMap(toc, spine)) {
        if (tocLabels.has(id)) continue;
        if (opts.extractorVersion >= 13 && !isTitleLikeTocLabel(label)) {
          if (isLikelyFrontMatterTitle(label)) frontMatterLabels.add(id);
          continue;
        }
        tocLabels.set(id, label);
      }
    }
    const chapters: ChapterHint[] = [];

    for (let i = 0; i < spine.length; i++) {
      const entry = spine[i];
      if (!entry?.id) continue;
      const chapter = guardLibrary(() => lib.loadChapter(entry.id));
      const chapterHtml = chapter?.html ?? '';
      if (!chapterHtml.trim()) continue;
      // Before the title is read, so a heading loses its reading too (#6245).
      const html = opts.extractorVersion >= 9 ? stripRubyReadings(chapterHtml) : chapterHtml;

      /* Title resolution mirrors the EPUB parser:
         - TOC label is the primary source.
         - Missing TOC entry → use the body's first <h1> as fallback, else
           "Chapter N".
         - TOC label generic ("Chapter 1") + body heading descriptive →
           merge as "Chapter 1 — The Real Title".
         - Both descriptive or both generic → keep TOC label as-is. */
      const tocTitle = labelWithoutReadings(tocLabels.get(entry.id)?.trim() ?? '', chapterHtml, html);
      const bodyHeading = extractFirstHeading(html);
      const { title: chTitle, synthesized } = resolveMobiChapterTitle(
        tocTitle,
        bodyHeading,
        chapters.length + 1,
      );
      // Drop the leading title heading so it isn't spoken twice (title beat +
      // body opening line) — see {@link stripTitleHeading}.
      const body = tagHesitantDialog(
        tagExcitedDialog(
          tagShoutingDialog(
            stripHtml(stripTitleHeading(html, chTitle), opts.extractorVersion),
            opts.extractorVersion,
          ),
          opts.extractorVersion,
        ),
        opts.extractorVersion,
      );
      if (!body) continue;
      chapters.push({
        id: chapters.length + 1,
        title: chTitle,
        body,
        ...(synthesized ? { titleSynthesized: true } : {}),
        ...(frontMatterLabels.has(entry.id) ? { frontMatterLabel: true } : {}),
      });
    }

    if (chapters.length === 0) {
      throw new UnusableMediaError('MOBI had no extractable text in its spine.');
    }

    const sourceText = chapters.map((c) => c.body).join('\n\n');
    const fileMeta = parseFilenameMetadata(opts.fileName);
    let resolvedTitle =
      headerTitle || fileMeta.title || opts.fileName?.replace(/\.[^.]+$/, '') || 'Untitled MOBI';
    let resolvedSeries = fileMeta.series;
    let resolvedSeriesPosition = fileMeta.seriesPosition;
    let seriesFromTitle = false;
    /* Bug B: MOBI metadata doesn't surface series fields, so when the
       filename pattern doesn't match either, fall back to splitting
       a `(Series Book N)` suffix off the title. */
    if (!resolvedSeries) {
      const fromTitle = parseSeriesFromTitle(resolvedTitle);
      if (fromTitle.series) {
        resolvedTitle = fromTitle.title;
        resolvedSeries = fromTitle.series;
        resolvedSeriesPosition = fromTitle.seriesPosition;
        seriesFromTitle = true;
      }
    }
    return {
      format: 'mobi',
      title: resolvedTitle,
      sourceText,
      chapters,
      author: headerAuthor || fileMeta.author,
      series: resolvedSeries,
      seriesPosition: resolvedSeriesPosition,
      seriesFromTitle,
    };
  } finally {
    /* Always destroy the parser instance (frees in-memory blob caches)
       and clean up the resource temp dir. */
    try {
      parser?.destroy();
    } catch {
      /* best-effort */
    }
    await rm(resourceDir, { recursive: true, force: true });
  }
}
