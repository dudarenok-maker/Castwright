/* Tolerance patches for @lingo-reader/mobi-parser's legacy `Mobi` class
   (#5728). The library is at its latest release (0.4.7) and its `Mobi` class
   is not exported, so a real book that trips one of its strict assumptions
   cannot be fixed upstream or by subclassing. Three shapes, each seen in
   real books, each a hard throw in the library:

   - `<img>` / `<audio>` / `<video>` with no `recindex` attribute:
     `replace()` does `match(...)[1]` on a null match. We have no use for the
     media, so the unresolvable tag is dropped before the library sees it.
   - a Table-of-Contents chunk that is not well-formed XML: the chunk is a
     slice of an HTML page cut at pagebreaks, so it can open with the closer
     of a `<div>` the previous chunk opened, end with unclosed tags, or carry
     `<br>`, unquoted attributes, bare `&`. The library re-parses it as
     strict XML ("Unexpected close tag") and the whole import dies. The chunk
     is repaired to well-formed XML — only when the library would reject it
     as it stands — and dropped (no TOC) if it nests absurdly deep.
   - a TOC anchor with no attributes at all: `parseNavMap` reads
     `a.$.filepos` off `undefined`. It gets an empty attribute bag, which is
     exactly what an anchor carrying only an `href` already gets.

   Each patch leaves an input the library already accepts as it is: a tag that
   resolved always had a recindex; an anchor that parsed always had attributes;
   and a TOC chunk is returned verbatim unless a strict XML parse of it (after
   the library's own `filepos=` quoting) would fail. The one exception is a
   chunk holding a processing instruction, a doctype or a malformed comment,
   which is rewritten even where the library tolerated it. TOC labels never
   reach a chapter title today (#5734), so books that import today produce
   byte-identical output at every extractor version.

   The prototype is reached through a throwaway instance parsed from a
   minimal synthetic MOBI. Idempotent per thread (the parse worker is a
   fresh thread per parse, so this runs once per book there). */

import { initMobiFile } from '@lingo-reader/mobi-parser';
import { buildMinimalMobi } from './minimal-mobi.js';

const HAS_RECINDEX = /recindex=["']?\d+["']?/;
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const BARE_AMP = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/gi;

interface TocNode {
  a?: Array<{ $?: Record<string, string> } | string>;
  children?: TocNode[];
}

interface MobiProto {
  replace: (this: unknown, html: string) => unknown;
  findTocChapter: (this: unknown, referenceStr: string) => { text: string } | undefined;
  parseNavMap: (this: unknown, children: TocNode[], toc: unknown[]) => void;
}

/** Drop `<img>` / `<audio>` / `<video>` tags the library could not resolve. */
export function dropUnresolvableMedia(html: string): string {
  return html
    .replace(/<img[^>]*>/g, (tag) => (HAS_RECINDEX.test(tag) ? tag : ''))
    .replace(/<(?:video|audio)[^>]*>/g, (tag) => (HAS_RECINDEX.test(tag) ? tag : ''));
}

/* Deepest element nesting a repaired TOC chunk may have. The library's
   `parseNavMap` recurses once per level (two frames, through our wrapper), so
   an unbounded stack of unclosed tags overflows the call stack. Real TOC
   chunks nest under ten deep. */
const MAX_TOC_DEPTH = 100;

/* An element with its attributes: quoted values may hold `>` (valid XML), but
   not `<`, so an unterminated quote ends at the next tag instead of scanning
   to the end of the chunk. The lookahead pins where the name ends, so a lone
   `<` followed by a long run of word characters cannot backtrack through it. */
const TOC_TOKEN =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[!?][^>]*>|<(\/?)([A-Za-z][\w:.-]*)(?=[\s/>])((?:"[^"<]*"|'[^'<]*'|[^<>"'])*?)(\/?)>|<|&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/gi;

/** One repairing scan. `implicitP` closes an open `<p>` when the next `<p>`
    opens (HTML's rule), so unclosed paragraphs sit side by side, not nested. */
function scanToc(html: string, implicitP: boolean): { out: string; repaired: boolean; tooDeep: boolean } {
  let repaired = false;
  let tooDeep = false;
  const stack: string[] = [];
  const lowers: string[] = [];
  const open = new Map<string, number>();
  const pop = (): string => {
    const lower = lowers.pop()!;
    open.set(lower, open.get(lower)! - 1);
    return stack.pop()!;
  };
  const out = html.replace(TOC_TOKEN, (m, closer, name, attrs, selfClose) => {
    if (m === '<' || m === '&') {
      repaired = true;
      return m === '<' ? '&lt;' : '&amp;';
    }
    if (m.startsWith('<!--')) {
      if (m.slice(4, -3).includes('--') || m.endsWith('--->')) {
        repaired = true;
        return '';
      }
      return m;
    }
    if (m.startsWith('<![CDATA[')) return m;
    if (name === undefined) {
      repaired = true;
      return '';
    }
    const lower = String(name).toLowerCase();
    if (closer) {
      if (!open.get(lower)) {
        repaired = true;
        return '';
      }
      const at = lowers.lastIndexOf(lower);
      let closers = '';
      if (stack.length - at > 1 || stack[at] !== name) repaired = true;
      while (stack.length > at) closers += `</${pop()}>`;
      return closers;
    }
    let attrText = '';
    for (const a of String(attrs).matchAll(/([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      const raw = a[2] ?? a[3] ?? a[4];
      if (raw === undefined || a[4] !== undefined) repaired = true;
      attrText += ` ${a[1]}="${(raw ?? a[1]).replace(BARE_AMP, '&amp;').replace(/"/g, '&quot;')}"`;
    }
    if (selfClose) return `<${name}${attrText}/>`;
    if (VOID_TAGS.has(lower)) {
      repaired = true;
      return `<${name}${attrText}/>`;
    }
    let prefix = '';
    if (implicitP && lower === 'p' && lowers[lowers.length - 1] === 'p') {
      prefix = `</${pop()}>`;
      repaired = true;
    }
    stack.push(String(name));
    lowers.push(lower);
    open.set(lower, (open.get(lower) ?? 0) + 1);
    if (stack.length > MAX_TOC_DEPTH) tooDeep = true;
    return `${prefix}<${name}${attrText}>`;
  });
  if (stack.length) repaired = true;
  let tail = '';
  while (stack.length) tail += `</${pop()}>`;
  return { out: out + tail, repaired, tooDeep };
}

/** Repair a TOC chunk to well-formed XML. Returns `html` itself when the
    library would accept it as it stands (it quotes `filepos=<digits>` itself
    before its strict parse, so that is applied first and is not a defect), and
    `undefined` when the chunk cannot be made safe to hand the library (nested
    deeper than {@link MAX_TOC_DEPTH}) — the book then imports without a TOC,
    which today changes nothing about its output (#5734).

    A chunk that needs repair is rewritten whole: stray and mis-nested closers
    dropped or closed, void tags self-closed, attributes quoted, bare `&` and
    `<` escaped, processing instructions / doctypes / malformed comments
    removed. Comments and CDATA sections that are well-formed survive. */
export function repairTocFragment(html: string): string | undefined {
  const quoted = html.replace(/filepos=(\d+)/gi, 'filepos="$1"');
  /* Plain scan first: it is the library's own view (nested <p> is legal XML),
     so a chunk it passes is left alone. Only a failing chunk is re-scanned
     with HTML's implicit-</p> rule. */
  if (!scanToc(quoted, false).repaired) return html;
  const fixed = scanToc(quoted, true);
  return fixed.tooDeep ? undefined : fixed.out;
}

let patching: Promise<void> | null = null;

async function applyPatches(scratchDir: string): Promise<void> {
  const probe = await initMobiFile(
    new Uint8Array(buildMinimalMobi('<html><head></head><body><p>x</p></body></html>')),
    scratchDir,
  );
  const proto = Object.getPrototypeOf(probe) as Partial<MobiProto> | null;
  (probe as unknown as { destroy(): void }).destroy();
  /* Under a mocked library the "instance" is a plain object: leave
     Object.prototype alone. */
  if (
    !proto ||
    proto === Object.prototype ||
    typeof proto.replace !== 'function' ||
    typeof proto.findTocChapter !== 'function' ||
    typeof proto.parseNavMap !== 'function'
  ) {
    if (proto !== Object.prototype) {
      console.warn('[mobi-library-patch] @lingo-reader/mobi-parser has changed shape; tolerance patches skipped');
    }
    return;
  }
  const { replace, findTocChapter, parseNavMap } = proto as MobiProto;
  proto.replace = function (html: string) {
    return replace.call(this, dropUnresolvableMedia(html));
  };
  proto.findTocChapter = function (referenceStr: string) {
    const chapter = findTocChapter.call(this, referenceStr);
    if (!chapter) return chapter;
    const text = repairTocFragment(chapter.text);
    return text === undefined ? undefined : { ...chapter, text };
  };
  proto.parseNavMap = function (children: TocNode[], toc: unknown[]) {
    for (const child of children) {
      const a = child.a?.[0];
      if (a && typeof a === 'object' && !a.$) a.$ = {};
      else if (typeof a === 'string') child.a![0] = { _: a, $: {} } as never;
    }
    return parseNavMap.call(this, children, toc);
  };
}

/** Make the legacy MOBI path tolerant of the shapes above. Best-effort: if the
    probe itself fails the real parse runs unpatched and reports its own error. */
export function ensureMobiLibraryTolerant(scratchDir: string): Promise<void> {
  patching ??= applyPatches(scratchDir).catch((err) => {
    console.warn('[mobi-library-patch] tolerance patches skipped; the probe parse failed:', err);
  });
  return patching;
}
