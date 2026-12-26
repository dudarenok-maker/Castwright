/* EPUB parser. Primary path is the epub2 library (walks the spine via
   `epub.flow` + `getChapter`'s transform, strips HTML to plain text). When epub2 yields
   zero chapters — or throws — we fall back to a yauzl-based raw-zip parser
   (`parseEpubRawZip`) that reads META-INF/container.xml → OPF → manifest +
   spine ourselves with namespace-prefix-tolerant regex. epub2's OPF walker
   only recognises UNPREFIXED element names, so publisher EPUBs that namespace
   every package element with an `opf:` prefix (`<opf:manifest>`, `<opf:item>`,
   `<opf:spine>`, `<opf:itemref>`) parse to an empty flow under epub2 — the
   fallback recovers them. The book's dc:title becomes the manuscript title. */

import { EPub } from 'epub2';
import { writeFile, mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, dirname, posix } from 'node:path';
import { resolve as urlResolve } from 'node:url';
import { safeSegment } from '../util/safe-path.js';
import { fromBuffer as yauzlFromBuffer, type ZipFile, type Entry } from 'yauzl';
import type { ChapterHint } from '../store/manuscripts.js';
import type { ParsedManuscript } from './text.js';
import { parseFilenameMetadata, parseSeriesFromTitle } from './text.js';
import { tagExcitedDialog, tagHesitantDialog, tagShoutingDialog } from './audio-tags.js';
import {
  stripHtml,
  extractFirstHeading,
  stripTitleHeading,
  labelWithoutReadings,
  stripRubyReadings,
  GENERIC_NCX_RE,
  decodeNamedEntities,
  decodeNumericEntities,
  codePointOr,
} from './html-utils.js';
import { UnusableMediaError } from './errors.js';

/** `extractorVersion` selects the extraction behaviour; see `version.ts`. It is
    required: a caller that omits it must fail typecheck rather than extract at
    v1 under a book stamped 2 (#4217). */
/** `scratchDir`: a directory the caller owns and removes (the parse worker's
    per-parse scratch, #4242); temp files go inside it instead of `tmpdir()`. */
type EpubOpts = {
  fileName?: string;
  sourcePath?: string;
  extractorVersion: number;
  scratchDir?: string;
};

/** Raw metadata both parse paths produce before the shared title/series
    resolution in {@link assembleManuscript}. */
interface RawMeta {
  title: string;
  author: string | null;
  series: string | null;
  seriesPosition: number | null;
}

/** Thrown when neither the epub2 path nor the raw-zip fallback can extract
    any text. Carries a classified, actionable message (DRM / image-only /
    no-spine) so the route can surface it instead of the cryptic generic.
    The route maps it to HTTP 415 ("we understood the EPUB format but can't
    use this particular file") via the shared UnusableMediaError base.
    Mirrors `DrmProtectedError` in `mobi.ts`. */
export class UnusableEpubError extends UnusableMediaError {
  constructor(message: string) {
    super(message);
    this.name = 'UnusableEpubError';
  }
}

export async function parseEpub(buffer: Buffer, opts: EpubOpts): Promise<ParsedManuscript> {
  /* When the caller already has the EPUB on disk (re-parse path: workspace
     book directory), read it straight from there. The temp-roundtrip path
     below was originally needed because epub2's createAsync only accepts a
     file path, but on Windows the mkdtemp+writeFile+createAsync sequence
     races against AV / OneDrive scanners that touch %TEMP% as soon as a
     new file appears, producing intermittent "Invalid/missing file" errors.
     Direct path is also one fewer copy. */
  let filePath: string;
  let tmp: string | null = null;
  if (opts.sourcePath) {
    filePath = opts.sourcePath;
  } else {
    tmp = await mkdtemp(join(opts.scratchDir ?? tmpdir(), 'epub-'));
    filePath = join(tmp, safeSegment(basename(opts.fileName ?? 'book.epub')));
    await writeFile(filePath, buffer);
  }
  try {
    const viaEpub2 = await tryEpub2Parse(filePath, opts);
    if (viaEpub2) return viaEpub2;
    /* epub2 found no extractable chapters (commonly a namespace-prefixed OPF
       it can't walk). Fall back to the raw-zip parser, reading the same
       bytes — from disk when sourcePath was given, otherwise the in-memory
       buffer (which may be empty when sourcePath wins). yauzl reads the
       Buffer directly, so no second temp file is needed. */
    const bytes = opts.sourcePath ? await readFile(filePath) : buffer;
    return await parseEpubRawZip(bytes, opts);
  } finally {
    /* Only clean up the tempdir we created. When sourcePath was given we
       did not create one. */
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
}

/** Resolve a chapter title from its NCX/spine label and the body's first
    heading. NCX/spine entry.title is the primary source, but many EPUBs ship
    generic labels ("Chapter 1") even when the chapter HTML body has a
    descriptive <h1> ("The Berth at Liverpool"):

    - NCX missing → use the body heading if any, else "Chapter N".
    - NCX descriptive → keep NCX (don't override authored metadata).
    - NCX generic ("Chapter 1") + body heading also generic → keep NCX
        (no information gained from merging two generics).
    - NCX generic + body heading descriptive → merge as
        "Chapter 1 — The Berth at Liverpool".

    Shared by the epub2 primary path and the raw-zip fallback so both title
    chapters identically. `synthesized` is true only for the made-up
    "Chapter N" fallback; every other branch is read from the manuscript. */
export function mergeChapterTitle(
  ncxTitle: string,
  bodyHeading: string | null,
  oneBasedIndex: number,
): { title: string; synthesized: boolean } {
  if (!ncxTitle) {
    return bodyHeading
      ? { title: bodyHeading, synthesized: false }
      : { title: `Chapter ${oneBasedIndex}`, synthesized: true };
  }
  if (GENERIC_NCX_RE.test(ncxTitle) && bodyHeading && !GENERIC_NCX_RE.test(bodyHeading)) {
    return { title: `${ncxTitle} — ${bodyHeading}`, synthesized: false };
  }
  return { title: ncxTitle, synthesized: false };
}

/** epub2 primary path. Returns null (rather than throwing) when epub2 can't
    open the file or yields zero chapters, so the caller falls back to the
    raw-zip parser instead of failing. */
async function tryEpub2Parse(filePath: string, opts: EpubOpts): Promise<ParsedManuscript | null> {
  let epub: EPub;
  try {
    // epub2's createAsync returns the parsed EPub instance.
    epub = await EPub.createAsync(filePath);
  } catch {
    return null;
  }
  try {
    const m = epub.metadata as unknown as Record<string, string | undefined>;
    // Calibre stores series in the `calibre:series` meta entry, surfaced by
    // epub2 under different keys across versions — check the common ones.
    const posRaw = (m['calibre:series_index'] ?? m.series_index ?? '') as string;
    const meta: RawMeta = {
      title: (m.title ?? '').trim(),
      author: (m.creator ?? '').trim() || null,
      series: ((m['calibre:series'] ?? m.series ?? '') as string).trim() || null,
      seriesPosition: posRaw ? parseFloat(posRaw) : null,
    };

    const chapters: ChapterHint[] = [];
    for (let i = 0; i < epub.flow.length; i++) {
      const entry = epub.flow[i];
      if (!entry?.id) continue;
      const raw = await new Promise<string>((resolve, reject) => {
        epub.getChapterRaw(entry.id!, (err: Error | null, text?: string) =>
          err ? reject(err) : resolve(text ?? ''),
        );
      });
      const chapterHtml = epubChapterHtml(epub, entry.id, raw);
      // Before the title is read, so a heading loses its reading too (#6245).
      const html = opts.extractorVersion >= 9 ? stripRubyReadings(chapterHtml) : chapterHtml;
      // Title from the epub2-supplied NCX/spine label, merged with the body
      // heading via the shared resolver (see {@link mergeChapterTitle}).
      const { title: chTitle, synthesized } = mergeChapterTitle(
        labelWithoutReadings(entry.title?.trim() ?? '', chapterHtml, html),
        extractFirstHeading(html),
        chapters.length + 1,
      );
      // Drop the leading title heading from the body so it isn't spoken twice
      // (title beat + body opening line) — see {@link stripTitleHeading}.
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
      });
    }

    if (chapters.length === 0) return null;
    return assembleManuscript(meta, chapters, opts);
  } catch {
    /* epub2 choked mid-walk (e.g. a chapter read failed). Defer to the raw-zip
       fallback, which re-parses the whole archive from scratch. */
    return null;
  }
}

/** epub2's `getChapter` transform over text already read with `getChapterRaw`,
    reimplemented step for step so its exact output — and every persisted
    sentence offset derived from it — is kept (#4239). It is not called any more
    because its body / script / style regexes are quadratic on a malformed
    chapter (`<script` x20000 held the import for a second; #5708); those three
    steps are the linear forms below, the rest is epub2 3.0.2's code, copied.
    `getChapter` rewrites each `href` from inside the zip's async inflate
    callback and throws `linkparts.shift is not a function` on `<a href="">`;
    there the throw was an uncaughtException no try/await can catch (before #4242
    the server exited; the parse now runs in a worker, `parse-in-worker.ts`).
    Here it runs in this call's own stack: the throw propagates to
    {@link tryEpub2Parse}'s catch and the whole book goes to
    {@link parseEpubRawZip}, as the older code did whenever the throw was
    catchable (a book with STORED zip entries). Pinned against the real
    `getChapter` by a differential test. */
export function epubChapterHtml(epub: EPub, id: string, raw: string): string {
  const manifest = epub.manifest as unknown as Record<string, { id: string; href: string }>;
  const meta = manifest[id];
  const path = epub.rootFile.split('/');
  let lookup = lookupByManifest.get(manifest);
  if (!lookup) {
    lookup = epub2ManifestLookup(manifest, Object.keys(manifest));
    lookupByManifest.set(manifest, lookup);
  }
  path.pop();
  const basePath = dirname(meta.href);
  // remove linebreaks (no multi line matches in JS regex!)
  let str = raw.replace(/\r?\n/g, '\u0000');
  str = epub2KeepBody(str);
  str = epub2RemoveBlocks(str, 'script');
  str = epub2RemoveBlocks(str, 'style');
  // remove onEvent handlers
  str = str.replace(/(\s)(on\w+)(\s*=\s*["']?[^"'\s>]*?["'\s>])/g, (_o, a, b, c) => a + 'skip-' + b + c);
  // replace images
  str = str.replace(/(?<=\s|^)(src\s*=\s*)(["']?)([^"'\n]*?)(\2)/g, (o, a, d, b, c) => {
    const img = posix.join(basePath, b);
    const element = lookup.bySrc(img);
    return element ? a + d + urlResolve(epub.imageroot, img) + c : o;
  });
  // replace links
  str = str.replace(/(\shref\s*=\s*["']?)([^"'\s>]*?)(["'\s>])/g, (_o, a, b, c) => {
    const linkparts = b && b.split('#');
    let link = path.concat([linkparts.shift() || '']).join('/').trim();
    const element = lookup.byLink(link);
    if (linkparts.length) link += '#' + linkparts.join('#');
    return element ? a + epub.linkroot + element.id + '/' + link + c : a + b + c;
  });
  // bring back linebreaks
  return str.replace(/\u0000/g, '\n').trim();
}

/* epub2's `src` / `href` rewrites find their manifest entry by walking every key for
   each attribute — 4000 images against a manifest of 4000 took 11.8 s (#5765). This
   answers the same lookups from maps built once per manifest, on first use. The first
   key in manifest order wins, as in the walk. A key whose `href` made the walk throw
   (`decodeURI` / `encodeURI` on a malformed escape, `split` on a non-string) still
   throws, but only when the walk would have reached it: when no earlier key matched.
   The maps read nothing but the manifest, so a book builds them once, not once per
   chapter (1000 chapters of a 1000-key manifest cost 3 s rebuilt each time). */
const lookupByManifest = new WeakMap<object, ReturnType<typeof epub2ManifestLookup>>();
function epub2ManifestLookup(manifest: Record<string, { id: string; href: string }>, keys: string[]) {
  type Built = { first: Map<string, number>; throwAt: number; error: unknown };
  const build = (candidates: (href: string) => string[]): Built => {
    const built: Built = { first: new Map(), throwAt: -1, error: undefined };
    keys.forEach((key, i) => {
      let found: string[];
      try {
        found = candidates(manifest[key].href);
      } catch (e) {
        if (built.throwAt < 0) {
          built.throwAt = i;
          built.error = e;
        }
        return;
      }
      for (const c of found) if (!built.first.has(c)) built.first.set(c, i);
    });
    return built;
  };
  const find = (built: Built, wanted: string): { id: string; href: string } | undefined => {
    const i = built.first.get(wanted) ?? Infinity;
    if (built.throwAt >= 0 && built.throwAt < i) throw built.error;
    return i === Infinity ? undefined : manifest[keys[i]];
  };
  let src: Built | undefined;
  let link: Built | undefined;
  return {
    bySrc: (img: string) =>
      find((src ??= build((href) => [href, decodeURI(href), encodeURI(href)])), img),
    byLink: (wanted: string) => find((link ??= build((href) => [href.split('#')[0]])), wanted),
  };
}

/* epub2's `.` stops at these; `\n` is gone by then (turned into U+0000), a lone `\r` is not. */
const EPUB2_LINE_BREAK_RE = /[\n\r\u2028\u2029]/g;

/* `/<body[^>]*?>(.*)<\/body[^>]*?>/i`, linear (#5708): `str = $1.trim()` on a
   match, else `s` unchanged. An opener ends at the first `>` after it; `(.*)`
   greedy stays inside one line, so the closer is the LAST `</body` that starts
   on that line and has a `>` somewhere after its name. Whether an opener
   succeeds depends only on where its `>` is, so openers sharing one are
   decided once, and a failed one does not settle a later one (a line break may
   sit between it and the closer). */
function epub2KeepBody(s: string): string {
  const open = /<body/gi;
  const close = /<\/body/gi;
  const lastGt = s.lastIndexOf('>');
  let failedGt = -1;
  let closer = -1; // first `</body` at or after the last opener's `>`; Infinity: none
  let lineEnd = -1; // first line break at or after the last opener's `>`; length: none
  for (let m = open.exec(s); m; m = open.exec(s)) {
    if (m.index + 5 <= failedGt) continue;
    const gt = s.indexOf('>', m.index + 5);
    if (gt < 0) return s;
    if (closer < gt + 1) {
      close.lastIndex = gt + 1;
      const c = close.exec(s);
      closer = c ? c.index : Infinity;
    }
    // No `</body` with a `>` after its name at or past this one: none for a later opener either.
    if (closer + 6 > lastGt) return s;
    if (lineEnd < gt + 1) {
      EPUB2_LINE_BREAK_RE.lastIndex = gt + 1;
      const b = EPUB2_LINE_BREAK_RE.exec(s);
      lineEnd = b ? b.index : s.length;
    }
    if (lineEnd < closer) {
      failedGt = gt;
      continue;
    }
    let last = closer;
    close.lastIndex = closer + 1;
    for (let c = close.exec(s); c && c.index < lineEnd && c.index + 6 <= lastGt; c = close.exec(s)) last = c.index;
    return s.slice(gt + 1, last).trim();
  }
  return s;
}

/* `s.replace(/<name[^>]*?>(.*?)<\/name[^>]*?>/ig, '')`, linear (#5708), by the
   same reasoning: the closer is the FIRST `</name` after the opener's `>` with no
   line break before it, and if its own `>` is missing no later one has one. */
function epub2RemoveBlocks(s: string, name: 'script' | 'style'): string {
  const open = new RegExp(`<${name}`, 'gi');
  const close = new RegExp(`</${name}`, 'gi');
  let out = '';
  let copied = 0;
  let failedGt = -1;
  let closer = -1;
  let lineEnd = -1;
  for (let m = open.exec(s); m; m = open.exec(s)) {
    const nameEnd = m.index + 1 + name.length;
    if (nameEnd <= failedGt) continue;
    const gt = s.indexOf('>', nameEnd);
    if (gt < 0) break;
    if (closer < gt + 1) {
      close.lastIndex = gt + 1;
      const c = close.exec(s);
      closer = c ? c.index : Infinity;
    }
    if (closer === Infinity) break;
    if (lineEnd < gt + 1) {
      EPUB2_LINE_BREAK_RE.lastIndex = gt + 1;
      const b = EPUB2_LINE_BREAK_RE.exec(s);
      lineEnd = b ? b.index : s.length;
    }
    if (lineEnd < closer) {
      failedGt = gt;
      continue;
    }
    const end = s.indexOf('>', closer + 2 + name.length);
    if (end < 0) break;
    out += s.slice(copied, m.index);
    copied = end + 1;
    open.lastIndex = copied;
  }
  return copied === 0 ? s : out + s.slice(copied);
}

/* The values `s.matchAll(new RegExp(`${opener}\b[^>]*\b${attr}="([^"]+)"`, 'gi'))`
   captures, in order, without its rescans (#5765): from each opener the pattern
   scans to the next `>` (or the end) for `attr`, and `[^>]*` being greedy it takes
   the LAST `attr="..."` that starts before that `>` (its value may run past it). A
   run of openers with no `>` or no such attribute after it was rescanned from every
   opener, which is quadratic. Here the last attribute of each `>`-free stretch is
   found once and shared by every opener in the stretch, and the next candidate is
   remembered so a failed search is never repeated. `opener` is regex source with
   no capture group; `attr` starts with a word character and holds no regex syntax.
   Exported for the differential test against the original pattern. */
export function* tagAttrValues(s: string, opener: string, attr: string): Generator<string, undefined> {
  for (const m of tagAttrMatches(s, opener, attr, 0)) yield m.value;
}

/* The same scan from index `from`, yielding where each match ends as well, for a
   caller that resumes after it (the NCX reader below). */
function* tagAttrMatches(
  s: string,
  opener: string,
  attr: string,
  from0: number,
): Generator<{ value: string; end: number }, undefined> {
  const open = new RegExp(`${opener}\\b`, 'gi');
  const cand = new RegExp(`(?<![A-Za-z0-9_])${attr}="([^"]+)"`, 'gi');
  const candidateFrom = rememberedSearch(cand, s);
  let gt = -1; // the `>` ending the stretch the cached `last` belongs to (s.length when none)
  let last: RegExpExecArray | null = null;
  for (let pos = from0; ; ) {
    open.lastIndex = pos;
    const m = open.exec(s);
    if (!m) return;
    const from = m.index + m[0].length;
    if (from > gt) {
      const at = s.indexOf('>', from);
      gt = at < 0 ? s.length : at;
      last = null;
      for (let c = candidateFrom(from); c && c.index < gt; c = candidateFrom(c.index + 1)) last = c;
    }
    if (last && last.index >= from) {
      pos = last.index + last[0].length;
      yield { value: last[1], end: pos };
    } else {
      pos = m.index + 1;
    }
  }
}

/* `/<dc:NAME[^>]*>([\s\S]*?)<\/dc:NAME>/i.exec(opf)?.[1] ?? ''`, linear (#5765): the
   first `<dc:NAME` ends at the first `>` after it and its closer is the first
   `</dc:NAME>` after that; when either is missing no later opener has one. Exported
   for the differential test against the original pattern. */
export function dcElementText(opf: string, name: 'title' | 'creator'): string {
  const open = new RegExp(`<dc:${name}`, 'i').exec(opf);
  if (!open) return '';
  const gt = opf.indexOf('>', open.index + open[0].length);
  if (gt < 0) return '';
  const close = new RegExp(`</dc:${name}>`, 'gi');
  close.lastIndex = gt + 1;
  const c = close.exec(opf);
  return c ? opf.slice(gt + 1, c.index) : '';
}

/* The attribute text of each `<item …>` of the package, in order. Nothing can match
   after the last `>` (the pattern ends at one), so the scan stops there and a trailing
   run of `<item` with no `>` is not rescanned from each (#5765). Exported so the
   timing test can drive the scan itself rather than the whole parse (#5875). */
export function* manifestItemAttrs(opf: string): Generator<string, undefined> {
  for (const m of opf.slice(0, opf.lastIndexOf('>') + 1).matchAll(/<(?:\w+:)?item\b([^>]*)>/gi)) {
    yield m[1];
  }
}

/** Raw-zip fallback: unzip the EPUB and parse the OPF ourselves, tolerant of
    namespace-prefixed package elements that defeat epub2. */
async function parseEpubRawZip(bytes: Buffer, opts: EpubOpts): Promise<ParsedManuscript> {
  let entries: Map<string, Buffer>;
  try {
    entries = await readAllZipEntries(bytes);
  } catch (err) {
    /* A zero-filled file (an interrupted download or sync) has no zip
       signature at all; yauzl reports it with a raw message that is not
       actionable and would answer 500 (#5728, #5617). */
    if (/end of central directory/i.test((err as Error).message)) {
      throw new UnusableEpubError(
        'This EPUB file is damaged or incomplete (it is not a readable zip, as after an ' +
          'interrupted download). Re-download or re-export the book and try again.',
      );
    }
    throw err;
  }

  /* 1. Locate the OPF via META-INF/container.xml (defensive fallback: the
        first *.opf entry). */
  let opfPath: string | undefined;
  const containerKey = findKeyCI(entries, 'META-INF/container.xml');
  if (containerKey) {
    const container = entries.get(containerKey)!.toString('utf8');
    opfPath = tagAttrValues(container, '<rootfile', 'full-path').next().value;
  }
  if (!opfPath || !entries.has(opfPath)) {
    opfPath = [...entries.keys()].find((k) => /\.opf$/i.test(k));
  }
  if (!opfPath || !entries.has(opfPath)) {
    throw new UnusableEpubError("Could not locate readable text in this EPUB's package document.");
  }

  const opf = entries.get(opfPath)!.toString('utf8');
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';

  /* 2. Manifest: id → { href, media-type }. `(?:\w+:)?` tolerates an `opf:`
        (or any) namespace prefix on the element name. */
  const manifest = new Map<string, { href: string; mediaType: string }>();
  for (const attrs of manifestItemAttrs(opf)) {
    const id = /\bid="([^"]+)"/i.exec(attrs)?.[1];
    const href = /\bhref="([^"]+)"/i.exec(attrs)?.[1];
    const mediaType = /\bmedia-type="([^"]+)"/i.exec(attrs)?.[1] ?? '';
    if (id && href) {
      manifest.set(id, { href: opts.extractorVersion >= 2 ? decodeXmlEntities(href) : href, mediaType });
    }
  }

  /* 3. Spine, in document order. */
  const spine: string[] = [];
  for (const idref of tagAttrValues(opf, '<(?:\\w+:)?itemref', 'idref')) {
    spine.push(idref);
  }

  /* 4. Metadata, for parity with the epub2 path. */
  const meta: RawMeta = {
    title: decodeEntities(dcElementText(opf, 'title')),
    author: decodeEntities(dcElementText(opf, 'creator')) || null,
    series: readCalibreMeta(opf, 'calibre:series'),
    seriesPosition: ((): number | null => {
      const raw = readCalibreMeta(opf, 'calibre:series_index');
      return raw ? parseFloat(raw) : null;
    })(),
  };

  /* 4b. NCX navMap titles, keyed by the content doc's zip path. Empty when no
        NCX is present — chapters then fall back to body headings, identical to
        the prior behaviour (srv-13: NCX parity with the epub2 path). */
  const ncxTitleByPath = parseNcxTitles(opf, manifest, opfDir, entries, opts.extractorVersion);

  /* 5. Resolve spine → chapters. Only XHTML/HTML/SVG docs carry prose; skip
        cover images, CSS, the NCX, etc. `linear="no"` is NOT filtered (the
        epub2 path doesn't either, and front matter holds real prose). */
  const HTML_TYPES = new Set(['application/xhtml+xml', 'text/html', 'image/svg+xml']);
  const chapters: ChapterHint[] = [];
  let resolvedHtmlDocs = 0;
  for (const idref of spine) {
    const item = manifest.get(idref);
    if (!item || !HTML_TYPES.has(item.mediaType)) continue;
    const buf = resolveEntry(entries, opfDir, item.href);
    if (!buf) continue;
    resolvedHtmlDocs += 1;
    /* Extract the <body> first — here we have the full document (epub2's
       getChapter trims it for the primary path), so <head>/<title>/<style> text would otherwise leak into the
       prose. */
    const rawBodyHtml = htmlBodyOnly(buf.toString('utf8'));
    // Before the title is read, so a heading loses its reading too (#6245).
    const bodyHtml = opts.extractorVersion >= 9 ? stripRubyReadings(rawBodyHtml) : rawBodyHtml;
    /* Title from the NCX navLabel (parity with the epub2 path), merged with
       the body heading. Try the raw and URL-decoded chapter paths — mirrors
       resolveEntry, since the NCX src and the manifest href may differ in
       %-encoding. Empty NCX → body heading, else a numbered label. */
    const chapterPath = normalizeZipPath(
      opfDir ? `${opfDir}/${item.href.split('#')[0]}` : item.href.split('#')[0],
    );
    let ncxTitle = ncxTitleByPath.get(chapterPath) ?? '';
    if (!ncxTitle) {
      try {
        ncxTitle = ncxTitleByPath.get(decodeURIComponent(chapterPath)) ?? '';
      } catch {
        /* malformed %-escape — keep the empty NCX title */
      }
    }
    const { title: chTitle, synthesized } = mergeChapterTitle(
      labelWithoutReadings(ncxTitle, rawBodyHtml, bodyHtml),
      extractFirstHeading(bodyHtml),
      chapters.length + 1,
    );
    // Drop the leading title heading so it isn't spoken twice — see
    // {@link stripTitleHeading}.
    const body = tagHesitantDialog(
      tagExcitedDialog(
        tagShoutingDialog(
          stripHtml(stripTitleHeading(bodyHtml, chTitle), opts.extractorVersion),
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
    });
  }

  /* 6. Still nothing → classify why so the user gets an actionable message. */
  if (chapters.length === 0) {
    if (findKeyCI(entries, 'META-INF/encryption.xml')) {
      throw new UnusableEpubError(
        'This EPUB is DRM-protected. Convert it to a DRM-free EPUB with Calibre first, then re-import.',
      );
    }
    if (resolvedHtmlDocs > 0) {
      throw new UnusableEpubError(
        'This EPUB appears to be image-only (scanned) with no extractable text.',
      );
    }
    throw new UnusableEpubError("Could not locate readable text in this EPUB's package document.");
  }

  return assembleManuscript(meta, chapters, opts);
}

/** Shared title/series resolution + ParsedManuscript assembly used by both
    parse paths. */
function assembleManuscript(
  meta: RawMeta,
  chapters: ChapterHint[],
  opts: EpubOpts,
): ParsedManuscript {
  let { title, series, seriesPosition } = meta;
  /* Bug B: when Calibre metadata is absent (common in non-Calibre-produced
     EPUBs) but the dc:title carries the series info in a parenthetical like
     "The Tidewatcher’s Oath (The Hollow Tide Book 3)", split it off so the saved
     book has clean title + populated series fields. The frontend surfaces an
     "auto-extracted from title — verify" chip when this fires. */
  let seriesFromTitle = false;
  if (!series && title) {
    const fromTitle = parseSeriesFromTitle(title);
    if (fromTitle.series) {
      title = fromTitle.title;
      series = fromTitle.series;
      seriesPosition = fromTitle.seriesPosition;
      seriesFromTitle = true;
    }
  }

  const sourceText = chapters.map((c) => c.body).join('\n\n');
  const fileMeta = parseFilenameMetadata(opts.fileName);
  return {
    format: 'epub',
    title: title || fileMeta.title || opts.fileName?.replace(/\.[^.]+$/, '') || 'Untitled EPUB',
    sourceText,
    chapters,
    author: meta.author || fileMeta.author,
    series: series || fileMeta.series,
    seriesPosition:
      seriesPosition != null && !Number.isNaN(seriesPosition)
        ? seriesPosition
        : fileMeta.seriesPosition,
    seriesFromTitle,
  };
}

/* ── raw-zip helpers ─────────────────────────────────────────────────── */

/** Read every entry of a zip Buffer into memory. Mirrors the pattern in
    `import/scan-import-folder.ts` (duplicated here rather than imported, to
    keep the parsers loosely coupled — same rationale as html-utils.ts's
    self-contained GENERIC_NCX_RE). EPUBs are bounded by the 50 MB upload
    limit, so loading the whole archive into RAM keeps this simple. */
function readAllZipEntries(bytes: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzlFromBuffer(bytes, { lazyEntries: true }, (err, zipFile) => {
      if (err || !zipFile) return reject(err ?? new Error('yauzl: empty zipFile'));
      const out = new Map<string, Buffer>();
      const z = zipFile as ZipFile;
      z.on('error', reject);
      z.on('end', () => resolve(out));
      z.on('entry', (entry: Entry) => {
        if (entry.fileName.endsWith('/')) {
          z.readEntry();
          return;
        }
        z.openReadStream(entry, (rsErr, rs) => {
          if (rsErr || !rs) return reject(rsErr ?? new Error('yauzl: empty read stream'));
          const chunks: Buffer[] = [];
          rs.on('data', (c: Buffer) => chunks.push(c));
          rs.on('end', () => {
            out.set(entry.fileName, Buffer.concat(chunks));
            z.readEntry();
          });
          rs.on('error', reject);
        });
      });
      z.readEntry();
    });
  });
}

/** Return the inner HTML of <body> (epub2's getChapter does this on the
    primary path; the raw-zip path has the whole document). Drops
    <script>/<style> blocks whose text content would otherwise leak into the
    stripped prose. Falls back to the whole input when there's no <body>.
    Exported for the differential test against the original regexes. */
export function htmlBodyOnly(html: string): string {
  /* `/<body\b[^>]*>([\s\S]*?)<\/body>/i`, linear (#5708): the opener ends at the
     first `>` after it and its closer is the first `</body>` after that, so the
     first `<body` decides for every later one. */
  let body = html;
  const open = /<body\b/i.exec(html);
  if (open) {
    const gt = html.indexOf('>', open.index + 5);
    if (gt >= 0) {
      BODY_CLOSE_RE.lastIndex = gt + 1;
      const close = BODY_CLOSE_RE.exec(html);
      if (close) body = html.slice(gt + 1, close.index);
    }
  }
  // Replace-until-stable: a single pass can leave a reconstructed script/style tag. Still one
  // pass per nesting level of a reconstructed tag, so quadratic on a deeply nested one (accepted as a known cost, #5735).
  let prev: string;
  do {
    prev = body;
    body = removeScriptAndStyle(body);
  } while (body !== prev);
  return body;
}

const BODY_CLOSE_RE = /<\/body>/gi;
const SCRIPT_STYLE_OPEN_RE = /<(script|style)\b/gi;
const SCRIPT_STYLE_CLOSE_RE = { script: /<\/script>/gi, style: /<\/style>/gi };

/* `s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')`, linear (#5708): an
   opener ends at the first `>` after it and its closer is the first `</name>`
   after that. When there is none for one opener there is none for any later
   opener of the same name, so that name is finished. */
function removeScriptAndStyle(s: string): string {
  const open = SCRIPT_STYLE_OPEN_RE;
  open.lastIndex = 0;
  const finished = { script: false, style: false };
  let out = '';
  let copied = 0;
  for (let m = open.exec(s); m; m = open.exec(s)) {
    const name = m[1].toLowerCase() as 'script' | 'style';
    if (finished[name]) continue;
    const gt = s.indexOf('>', m.index + 1 + name.length);
    if (gt < 0) break;
    const closer = SCRIPT_STYLE_CLOSE_RE[name];
    closer.lastIndex = gt + 1;
    const c = closer.exec(s);
    if (!c) {
      finished[name] = true;
      continue;
    }
    out += s.slice(copied, m.index);
    copied = c.index + c[0].length;
    open.lastIndex = copied;
  }
  return copied === 0 ? s : out + s.slice(copied);
}

/** Parse the NCX navMap into a map of (normalised zip path of the content
    doc) → navLabel text, so the raw-zip fallback can title chapters from the
    authored navLabels the way the epub2 path does (srv-13). Namespace-prefix
    tolerant and entity-decoded. Returns an empty map when no NCX is found —
    callers then fall back to body headings. EPUB3-only nav docs (nav.xhtml)
    are out of scope: epub2's own flow titles don't read them either. */
function parseNcxTitles(
  opf: string,
  manifest: Map<string, { href: string; mediaType: string }>,
  opfDir: string,
  entries: Map<string, Buffer>,
  extractorVersion: number,
): Map<string, string> {
  const titles = new Map<string, string>();

  /* Locate the NCX: spine toc="<id>" → manifest href, else the manifest item
     whose media-type is the NCX type, else any *.ncx entry. */
  let ncxHref: string | undefined;
  const tocId = tagAttrValues(opf, '<(?:\\w+:)?spine', 'toc').next().value;
  if (tocId) ncxHref = manifest.get(tocId)?.href;
  if (!ncxHref) {
    for (const item of manifest.values()) {
      if (item.mediaType === 'application/x-dtbncx+xml') {
        ncxHref = item.href;
        break;
      }
    }
  }

  let ncxBuf: Buffer | undefined;
  let ncxPath: string | undefined;
  if (ncxHref) {
    const clean = ncxHref.split('#')[0];
    ncxBuf = resolveEntry(entries, opfDir, ncxHref);
    ncxPath = normalizeZipPath(opfDir ? `${opfDir}/${clean}` : clean);
  }
  if (!ncxBuf) {
    const key = [...entries.keys()].find((k) => /\.ncx$/i.test(k));
    if (key) {
      ncxBuf = entries.get(key);
      ncxPath = key;
    }
  }
  if (!ncxBuf || !ncxPath) return titles;

  /* NCX `content src` is relative to the NCX file's own directory, not the
     OPF's (they often differ). */
  const ncxDir = ncxPath.includes('/') ? ncxPath.slice(0, ncxPath.lastIndexOf('/')) : '';
  const ncx = ncxBuf.toString('utf8');

  /* Each navPoint pairs a <navLabel><text> with a <content src>. navLabel
     precedes content within a navPoint (standard NCX ordering), so a
     non-greedy text-then-src match pairs them even for nested navMaps. Store
     both raw and URL-decoded keys so a chapter lookup hits regardless of which
     side carries the %-encoding (mirrors resolveEntry). First entry wins. */
  for (const [rawLabel, rawSrc] of ncxNavPoints(ncx)) {
    const label = decodeEntities(rawLabel);
    const src = (extractorVersion >= 2 ? decodeXmlEntities(rawSrc) : rawSrc).split('#')[0];
    if (!label || !src) continue;
    const key = normalizeZipPath(ncxDir ? `${ncxDir}/${src}` : src);
    if (!titles.has(key)) titles.set(key, label);
    try {
      const decoded = decodeURIComponent(key);
      if (decoded !== key && !titles.has(decoded)) titles.set(decoded, label);
    } catch {
      /* malformed %-escape — the raw key still got stored above */
    }
  }
  return titles;
}

/* The `[text, src]` pairs of
   `ncx.matchAll(/<(?:\w+:)?navPoint\b[\s\S]*?<(?:\w+:)?text>([\s\S]*?)<\/(?:\w+:)?text>[\s\S]*?<(?:\w+:)?content\b[^>]*\bsrc="([^"]+)"/gi)`,
   without its rescans (#5765): every lazy part is the FIRST occurrence after the one
   before it, a later `<text>` or `</text>` only leaves fewer places for the `content`
   tail, so when the tail fails the original fails for every later opener too and the
   scan ends. A run of `<navPoint` with no `<text>` after it was rescanned to the end
   from every opener. Exported for the differential test against the original. */
export function* ncxNavPoints(ncx: string): Generator<[string, string], undefined> {
  const open = /<(?:\w+:)?navPoint\b/gi;
  const text = /<(?:\w+:)?text>/gi;
  const textEnd = /<\/(?:\w+:)?text>/gi;
  for (let pos = 0; ; ) {
    open.lastIndex = pos;
    const o = open.exec(ncx);
    if (!o) return;
    text.lastIndex = o.index + o[0].length;
    const t = text.exec(ncx);
    if (!t) return;
    const labelAt = t.index + t[0].length;
    textEnd.lastIndex = labelAt;
    const e = textEnd.exec(ncx);
    if (!e) return;
    const src = tagAttrMatches(ncx, '<(?:\\w+:)?content', 'src', e.index + e[0].length).next().value;
    if (!src) return;
    yield [ncx.slice(labelAt, e.index), src.value];
    pos = src.end;
  }
}

/** Case-insensitive zip-key lookup (META-INF casing can drift). */
function findKeyCI(entries: Map<string, Buffer>, target: string): string | undefined {
  if (entries.has(target)) return target;
  const lower = target.toLowerCase();
  for (const k of entries.keys()) if (k.toLowerCase() === lower) return k;
  return undefined;
}

/** Resolve a manifest href (relative to the OPF's directory) to a zip entry,
    trying both the raw and URL-decoded path. EPUB hrefs use forward slashes. */
function resolveEntry(
  entries: Map<string, Buffer>,
  opfDir: string,
  href: string,
): Buffer | undefined {
  const cleanHref = href.split('#')[0];
  const normalized = normalizeZipPath(opfDir ? `${opfDir}/${cleanHref}` : cleanHref);
  const candidates = [normalized];
  try {
    candidates.push(decodeURIComponent(normalized));
  } catch {
    /* malformed %-escape — the raw candidate still gets a shot */
  }
  for (const c of candidates) {
    const hit = entries.get(c);
    if (hit) return hit;
  }
  return undefined;
}

/** Collapse `.`/`..` segments and normalise slashes in a zip-relative path. */
function normalizeZipPath(p: string): string {
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join('/');
}

/** Read a Calibre `<meta name="…" content="…">` value, tolerant of attribute
    order. Returns null when absent. */
export function readCalibreMeta(opf: string, name: string): string | null {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const value = calibreMetaForward(opf, esc) ?? calibreMetaReverse(opf, esc);
  return value === null ? null : decodeEntities(value);
}

/* `readCalibreMeta` was two regexes, each rescanning to the end from every `<meta`
   opener of a run (`<meta` x20000 took 12 s, `<meta name="calibre:series"` x1000 took
   14 s; #5765):
     <meta\b[^>]*\bname="NAME"[^>]*\bcontent="([^"]+)"
     <meta\b[^>]*\bcontent="([^"]+)"[^>]*\bname="NAME"
   An opener's reach is the stretch up to the next `>`: the attributes sit in it, only a
   value may run past it. Every opener of one stretch sees the same candidates, the
   later ones fewer, so one that fails ends the stretch. Greedy `[^>]*` takes the LAST
   candidate that completes the pattern. The searches are remembered, by the
   same {@link rememberedSearch} that {@link tagAttrValues} uses, so none is repeated. */
const META_OPEN = /<(?:\w+:)?meta\b/gi;
const NOT_WORD = '(?<![A-Za-z0-9_])';

/** A search that remembers its last answer: asked again from a place at or before
    that answer (and at or after where it began), it does not rescan. */
function rememberedSearch(re: RegExp, s: string): (from: number) => RegExpExecArray | null {
  let at = -1;
  let hit: RegExpExecArray | null = null;
  return (from) => {
    if (at < 0 || from < at || (hit && from > hit.index)) {
      re.lastIndex = from;
      hit = re.exec(s);
      at = from;
    }
    return hit;
  };
}

function calibreMetaForward(opf: string, esc: string): string | null {
  const open = new RegExp(META_OPEN);
  const findName = rememberedSearch(new RegExp(`${NOT_WORD}name="${esc}"`, 'gi'), opf);
  const findContent = rememberedSearch(new RegExp(`${NOT_WORD}content="([^"]+)"`, 'gi'), opf);
  for (let pos = 0; ; ) {
    open.lastIndex = pos;
    const m = open.exec(opf);
    if (!m) return null;
    const from = m.index + m[0].length;
    const at = opf.indexOf('>', from);
    const gt = at < 0 ? opf.length : at;
    const n = findName(from);
    if (n && n.index < gt) {
      let last: RegExpExecArray | null = null;
      for (let c = findContent(n.index + n[0].length); c && c.index < gt; c = findContent(c.index + 1)) last = c;
      if (last) return last[1];
    }
    pos = gt;
  }
}

function calibreMetaReverse(opf: string, esc: string): string | null {
  const open = new RegExp(META_OPEN);
  const findName = rememberedSearch(new RegExp(`${NOT_WORD}name="${esc}"`, 'gi'), opf);
  const findContent = rememberedSearch(new RegExp(`${NOT_WORD}content="([^"]+)"`, 'gi'), opf);
  const findGt = rememberedSearch(/>/g, opf);
  for (let pos = 0; ; ) {
    open.lastIndex = pos;
    const m = open.exec(opf);
    if (!m) return null;
    const from = m.index + m[0].length;
    const at = opf.indexOf('>', from);
    const gt = at < 0 ? opf.length : at;
    let last: RegExpExecArray | null = null;
    for (let c = findContent(from); c && c.index < gt; c = findContent(c.index + 1)) {
      const after = c.index + c[0].length;
      const n = findName(after);
      const g = findGt(after);
      if (n && (!g || n.index < g.index)) last = c;
    }
    if (last) return last[1];
    pos = gt;
  }
}

/** Decode the five predefined XML entities plus numeric references, once.
    Used for raw-zip OPF `href` and NCX `src` attribute values (#4217). It is
    deliberately NOT `decodeEntities`: that decodes the whole HTML5 named set,
    folds U+00A0 to a space (breaking a file name with a literal U+00A0), trims,
    and runs numeric references after named ones (so `&amp;#39;` would be
    unescaped twice). An attribute value is unescaped exactly once; invalid
    numeric references and unknown names are left as typed. */
export function decodeXmlEntities(s: string): string {
  return s.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g,
    (m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
      if (hex !== undefined) return codePointOr(m, parseInt(hex, 16));
      if (dec !== undefined) return codePointOr(m, parseInt(dec, 10));
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name as string] ?? m;
    },
  );
}

/** Decode entities in OPF metadata (title / author / series) and NCX chapter
    labels. Shares `stripHtml`'s decode rules BY CONSTRUCTION, via
    `decodeNamedEntities` — the previous hand-rolled copy claimed to "match
    stripHtml" and had already drifted (no numeric support at all, so the hex
    apostrophe from the Coalfall regression stayed literal in titles long after
    `stripHtml` was fixed). Three copies of one list is what produced #2310;
    there is now one. */
export function decodeEntities(s: string): string {
  return decodeNumericEntities(decodeNamedEntities(s)).trim();
}
