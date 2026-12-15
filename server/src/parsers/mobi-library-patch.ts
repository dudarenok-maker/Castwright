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
     is repaired to well-formed XML — only when the library's own strict
     parser rejects it as it stands — and dropped (no TOC) if the repair still
     fails that parser or the chunk nests absurdly deep.
   - a TOC chunk with no element in it (bare text, a lone comment): the
     library reads `children` off a text-only `<wrapper>` and iterates
     `undefined`. There is no TOC to read, so none is built.
   - a TOC anchor with no attributes at all: `parseNavMap` reads
     `a.$.filepos` off `undefined`. It gets an empty attribute bag, which is
     exactly what an anchor carrying only an `href` already gets.
   - a TOC anchor with inline markup (`1. <i>Title</i>`): the library labels an
     entry with the anchor's own text nodes only, so the label is truncated or
     missing. The markup inside each anchor is flattened to its text, in
     document order, so the label is the whole anchor text (#5734).

   Each patch leaves an input the library already accepts as it is: a tag that
   resolved always had a recindex; an anchor that parsed always had attributes;
   and a TOC chunk is repaired only when the library's strict XML parser (after
   its own `filepos=` quoting) rejects it, whatever it holds (named entities,
   `<br></br>`, doctypes, processing instructions). The exceptions are a chunk
   nested deeper than {@link MAX_TOC_DEPTH}, which the library would recurse
   through once per level, and the anchor flattening below, which changes only
   the text inside an anchor and is itself checked against that parser, so a
   chunk the library accepts is never turned into one it rejects. At extractor versions 1-3 TOC
   labels never reach a chapter title, so output there is byte-identical. From
   v4 they do (#5734): the labels (the repair's normalisation, whether a chunk
   is kept or dropped, and `flattenTocAnchors`' output) feed legacy-MOBI titles
   and, via the heading strip, bodies. A change here that alters labels or TOC
   presence therefore changes pinned v4 output and needs a new extractor
   version.

   The prototype is reached through a throwaway instance parsed from a
   minimal synthetic MOBI. Idempotent per thread (the parse worker is a
   fresh thread per parse, so this runs once per book there). */

import { createRequire } from 'node:module';
import { initMobiFile } from '@lingo-reader/mobi-parser';
import { buildMinimalMobi } from './minimal-mobi.js';

const HAS_RECINDEX = /recindex=["']?\d+["']?/;
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const BARE_AMP = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/gi;
const XML_ENTITY = /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/iy;
const NUMERIC_REF = /&#(?:x([0-9a-f]+)|(\d+));/gi;

/* sax 1.6.1 strict mode newly rejects a numeric reference to a C0 control other
   than NUL / tab / LF / CR, a surrogate, U+FFFE or U+FFFF, which 1.6.0 decoded to
   the raw character. The raw character itself is accepted, so the repair writes
   that in its place and the labels stay what they were before the bump. NUL is
   left alone: 1.6.0 already rejected `&#0;` (and its all-zero spellings), so that
   chunk keeps failing and the TOC is dropped, exactly as on main. */
function rawIfIllegalRef(ref: string): string {
  const m = /^&#(?:x([0-9a-f]+)|(\d+));$/i.exec(ref);
  if (!m) return ref;
  const cp = m[1] !== undefined ? parseInt(m[1], 16) : parseInt(m[2]!, 10);
  const illegal =
    (cp > 0 && cp < 0x20 && cp !== 9 && cp !== 10 && cp !== 13) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    cp === 0xfffe ||
    cp === 0xffff;
  return illegal ? String.fromCodePoint(cp) : ref;
}
const rawIllegalRefs = (text: string): string => text.replace(NUMERIC_REF, rawIfIllegalRef);

/* The XML parser the library parses a TOC chunk with (its bundled xml2js fork
   drives `sax` in strict mode). Deciding "would the library reject this?" with
   the same parser beats listing the syntax it dislikes: the list was always
   one shape short. sax is not the whole of it, though: the fork has reserved
   keys of its own, and `strictVerdict` rejects the one an element name can hit. */
interface SaxParser {
  onerror: () => void;
  onopentag: (node: { name: string; isSelfClosing?: boolean }) => void;
  onclosetag: (name: string) => void;
  ontext: (text: string) => void;
  oncdata: (text: string) => void;
  position: number;
  write(chunk: string): SaxParser;
  close(): SaxParser;
}
const sax = createRequire(import.meta.url)('sax') as {
  parser(strict: boolean, opts: Record<string, unknown>): SaxParser;
};

interface TocNode {
  a?: Array<{ $?: Record<string, string> } | string>;
  children?: TocNode[];
}

interface MobiProto {
  replace: (this: unknown, html: string) => unknown;
  findTocChapter: (this: unknown, referenceStr: string) => { text: string } | undefined;
  parseNavMap: (this: unknown, children: TocNode[] | undefined, toc: unknown[]) => void;
}

/** Splits `s` into `head`, up to and including its last `>` (empty when there
    is none), and `tail`, the rest. Same cut as `replaceUpToLastGt` in html-utils. */
export function throughLastGt(s: string): { head: string; tail: string } {
  const cut = s.lastIndexOf('>') + 1;
  return { head: s.slice(0, cut), tail: s.slice(cut) };
}

/** Drop `<img>` tags the library could not resolve. */
export function dropUnresolvableImages(html: string): string {
  return html.replace(/<img[^>]*>/g, (tag) => (HAS_RECINDEX.test(tag) ? tag : ''));
}

/** Drop `<audio>` / `<video>` tags the library could not resolve. */
export function dropUnresolvableAvMedia(html: string): string {
  return html.replace(/<(?:video|audio)[^>]*>/g, (tag) => (HAS_RECINDEX.test(tag) ? tag : ''));
}

/* Deepest element nesting a repaired TOC chunk may have. The library's
   `parseNavMap` recurses once per level (two frames, through our wrapper), so
   an unbounded stack of unclosed tags overflows the call stack. Real TOC
   chunks nest under ten deep. */
const MAX_TOC_DEPTH = 100;

/* An element with its attributes: quoted values may hold `>` (valid XML), but
   not `<`, so an unterminated quote ends at the next tag instead of scanning
   to the end of the chunk. The lookahead pins where the name ends, so a lone
   `<` followed by a long run of word characters cannot backtrack through it.
   Sticky: matched at one position, never searched for. */
const TOC_TAG = /<(\/?)([A-Za-z][\w:.-]*)(?=[\s/>])((?:"[^"<]*"|'[^'<]*'|[^<>"'])*?)(\/?)>/iy;

/** How the library's strict parser sees a TOC chunk: `ok` when it parses it,
    `deep` when it parses but nests past {@link MAX_TOC_DEPTH}, else `bad`. */
function strictVerdict(html: string): 'ok' | 'deep' | 'bad' {
  /* The library's own wrapping, quoting included (findTocChapter's caller). */
  const wrapped = `<wrapper>${html.replace(/filepos=(\d+)/gi, 'filepos="$1"')}</wrapper>`;
  const parser = sax.parser(true, { trim: false, normalize: false, xmlns: false });
  let bad = false;
  let depth = 0;
  let deep = false;
  /* Stop at the first error: sax carries on after one, and each stray closer
     then walks its whole open-tag stack, which is quadratic on hostile input. */
  parser.onerror = () => {
    throw new Error('rejected');
  };
  parser.onopentag = (node) => {
    /* sax accepts `_`, but the library's xml2js fork files an element's text
       under that key, so a child named `_` makes it throw on the parent's close. */
    if (node.name === '_') throw new Error('rejected');
    if (++depth - 1 > MAX_TOC_DEPTH) deep = true;
  };
  parser.onclosetag = () => {
    depth--;
  };
  try {
    parser.write(wrapped).close();
  } catch {
    bad = true;
  }
  return bad ? 'bad' : deep ? 'deep' : 'ok';
}

/** First index of `needle` at or after each successive `from`, remembering the
    last answer: `from` only ever grows, so a miss stays a miss and a hit stays
    valid until the scan passes it. An opener with no terminator after it then
    costs one search for the whole chunk, not one per opener. */
function monotonicFinder(html: string, needle: string): (from: number) => number {
  let found = -2;
  return (from) => {
    if (found !== -1 && found < from) found = html.indexOf(needle, from);
    return found;
  };
}

/** One repairing scan. `implicitP` closes an open `<p>` when the next `<p>`
    opens (HTML's rule), so unclosed paragraphs sit side by side, not nested. */
function scanToc(html: string, implicitP: boolean): { out: string; tooDeep: boolean } {
  let tooDeep = false;
  const stack: string[] = [];
  const lowers: string[] = [];
  const open = new Map<string, number>();
  const pop = (): string => {
    const lower = lowers.pop()!;
    open.set(lower, open.get(lower)! - 1);
    return stack.pop()!;
  };
  const findCommentEnd = monotonicFinder(html, '-->');
  const findCdataEnd = monotonicFinder(html, ']]>');
  const findGt = monotonicFinder(html, '>');
  const handle = (m: string, closer?: string, name?: string, attrs?: string, selfClose?: string): string => {
    if (m === '<' || m === '&') return m === '<' ? '&lt;' : '&amp;';
    if (m.startsWith('<!--')) {
      /* A `<!--...>` that never closed with `-->` is no comment either. */
      return m.length < 7 || !m.endsWith('-->') || m.slice(4, -3).includes('--') || m.endsWith('--->') ? '' : m;
    }
    if (m.startsWith('<![CDATA[')) return m;
    if (name === undefined) return '';
    const lower = name.toLowerCase();
    if (closer) {
      if (!open.get(lower)) return '';
      const at = lowers.lastIndexOf(lower);
      let closers = '';
      while (stack.length > at) closers += `</${pop()}>`;
      return closers;
    }
    let attrText = '';
    for (const a of String(attrs).matchAll(/([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      const raw = a[2] ?? a[3] ?? a[4];
      attrText += ` ${a[1]}="${rawIllegalRefs((raw ?? a[1]).replace(BARE_AMP, '&amp;')).replace(/"/g, '&quot;')}"`;
    }
    if (selfClose) return `<${name}${attrText}/>`;
    if (VOID_TAGS.has(lower)) return `<${name}${attrText}/>`;
    let prefix = '';
    if (implicitP && lower === 'p' && lowers[lowers.length - 1] === 'p') prefix = `</${pop()}>`;
    stack.push(name);
    lowers.push(lower);
    open.set(lower, (open.get(lower) ?? 0) + 1);
    if (stack.length > MAX_TOC_DEPTH) tooDeep = true;
    return `${prefix}<${name}${attrText}>`;
  };

  /* Handle the token starting at `p` (a `<` or `&`): its length and what
     replaces it, or null for a well-formed entity that stays as it is. */
  const tokenAt = (p: number): { length: number; replacement: string } | null => {
    if (html[p] === '&') {
      XML_ENTITY.lastIndex = p;
      const ref = XML_ENTITY.exec(html);
      if (!ref) return { length: 1, replacement: handle('&') };
      const raw = rawIfIllegalRef(ref[0]);
      return raw === ref[0] ? null : { length: ref[0].length, replacement: raw };
    }
    const head = html.slice(p, p + 9).toUpperCase();
    let end = -1;
    let terminatorLength = 0;
    if (head.startsWith('<!--') && (end = findCommentEnd(p + 4)) !== -1) terminatorLength = 3;
    else if (head === '<![CDATA[' && (end = findCdataEnd(p + 9)) !== -1) terminatorLength = 3;
    else if ((html[p + 1] === '!' || html[p + 1] === '?') && (end = findGt(p + 2)) !== -1) terminatorLength = 1;
    if (terminatorLength) {
      const length = end + terminatorLength - p;
      return { length, replacement: handle(html.slice(p, p + length)) };
    }
    TOC_TAG.lastIndex = p;
    const tag = TOC_TAG.exec(html);
    if (tag) return { length: tag[0].length, replacement: handle(tag[0], tag[1], tag[2], tag[3], tag[4]) };
    return { length: 1, replacement: handle('<') };
  };

  let out = '';
  let copied = 0;
  const marks = /[<&]/g;
  for (let m = marks.exec(html); m; m = marks.exec(html)) {
    const token = tokenAt(m.index);
    if (!token) continue;
    out += html.slice(copied, m.index) + token.replacement;
    copied = m.index + token.length;
    marks.lastIndex = copied;
  }
  out += html.slice(copied);
  let tail = '';
  while (stack.length) tail += `</${pop()}>`;
  return { out: out + tail, tooDeep };
}

/** Repair a TOC chunk to well-formed XML. Returns `html` itself whenever the
    library's strict parser accepts it as it stands (it quotes
    `filepos=<digits>` itself before parsing, so that is applied first and is
    not a defect), and `undefined` when the chunk cannot be made safe to hand
    the library: nested deeper than {@link MAX_TOC_DEPTH}, or still rejected
    after the repair. The book then imports without a TOC: no change at
    extractor versions 1-3, but from v4 its titles (and, via the heading strip,
    bodies) lose the TOC labels, so keeping vs dropping a chunk is pinned v4
    output (#5734).

    A chunk the parser rejects is rewritten whole: stray and mis-nested closers
    dropped or closed, void tags self-closed, attributes quoted and spaced,
    bare `&` and `<` escaped, processing instructions / doctypes / malformed
    comments removed. Comments and CDATA sections that are well-formed
    survive. */
export function repairTocFragment(html: string): string | undefined {
  const verdict = strictVerdict(html);
  if (verdict === 'ok') return html;
  if (verdict === 'deep') return undefined;
  const fixed = scanToc(html.replace(/filepos=(\d+)/gi, 'filepos="$1"'), true);
  return fixed.tooDeep || strictVerdict(fixed.out) !== 'ok' ? undefined : fixed.out;
}

/* Elements whose edges end a line of text, so `<div>One</div><div>Two</div>`
   reads "One Two", not "OneTwo". */
const BLOCK_TAGS = new Set([
  'address', 'blockquote', 'center', 'dd', 'div', 'dl', 'dt', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hr', 'li', 'ol', 'p', 'pre', 'table', 'td', 'th', 'tr', 'ul',
]);
const WRAPPER_OPEN = '<wrapper>'.length;

/** Flatten the inline markup inside each TOC anchor to its text, in document
    order. The library labels an entry with `a._`, the anchor's own text nodes
    only, so `1. <i>The Lamp</i>` came out as `1.` and `<b>The Lamp</b>` as no
    label at all. Walks the chunk with the library's own parser, in one pass:
    anchors are paired by depth (a self-closing `<a/>` opens nothing, a nested
    anchor folds into the outer one), and a `>` in an attribute value is no
    concern. Text and CDATA are kept, a space stands for `<br>` and block
    boundaries. An anchor with no inner markup is left byte-for-byte as it is.

    The result is only ever one the library accepts: a chunk its strict parser
    rejects, or a flattening it would reject, comes back as it was, so this can
    not be what turns a readable book into a 415. (A chunk with markup has its
    `filepos=<digits>` quoted, as the library would do itself.) */
export function flattenTocAnchors(html: string): string {
  const quoted = html.replace(/filepos=(\d+)/gi, 'filepos="$1"');
  const parser = sax.parser(true, { trim: false, normalize: false, xmlns: false });
  const pieces: string[] = [];
  let copied = 0;
  let depth = 0; // open anchors
  const isAnchor: boolean[] = []; // per open element: is it one that counts
  let text = '';
  let innerStart = 0;
  let replaced = false;
  const at = () => parser.position - WRAPPER_OPEN; // index just past the token that fired
  parser.onerror = () => {
    throw new Error('rejected');
  };
  parser.onopentag = (node) => {
    const lower = node.name.toLowerCase();
    const counts = lower === 'a' && !node.isSelfClosing;
    isAnchor.push(counts);
    if (counts && depth++ === 0) {
      innerStart = at();
      text = '';
    } else if (depth && (lower === 'br' || BLOCK_TAGS.has(lower))) text += ' ';
  };
  parser.onclosetag = (name) => {
    if (!isAnchor.pop()) {
      if (depth && BLOCK_TAGS.has(name.toLowerCase())) text += ' ';
      return;
    }
    if (--depth) return;
    const innerEnd = quoted.lastIndexOf('<', at() - 1);
    if (quoted.indexOf('<', innerStart) >= innerEnd) return; // no inner markup
    const label = text.replace(/\s+/g, ' ').trim().replace(/&/g, '&amp;').replace(/</g, '&lt;');
    pieces.push(quoted.slice(copied, innerStart), label);
    copied = innerEnd;
    replaced = true;
  };
  const collect = (t: string) => {
    if (depth) text += t;
  };
  parser.ontext = collect;
  parser.oncdata = collect;
  try {
    parser.write(`<wrapper>${quoted}</wrapper>`).close();
  } catch {
    return html;
  }
  if (!replaced) return html;
  const flat = pieces.join('') + quoted.slice(copied);
  return strictVerdict(flat) === 'ok' ? flat : html;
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
    /* Every pass below (our two drops and the library's three) replaces only
       text that ends in `>`, and a replacement never adds a `>` outside a tag it
       already matched. So nothing after the text's last `>` is ever touched, and
       no match can span a cut there: running a pass on the head and appending the
       tail is output-identical. Without the cut, a malformed tail (a run of `<a`,
       `<img` or `<video` openers with no `>` after it) made each pass rescan to
       the end of the text from every opener (#5765).
       Only the drops remove a `>` (the whole tag, its `>` included), and the
       library's passes keep the tag's. A drop can therefore leave the openers in
       front of it with no `>` after them, which is the stall again. So the cut is
       taken afresh before each pass that follows a drop: every pass sees text
       whose openers all have a `>` after them. The tails come back in reverse. */
    const cut1 = throughLastGt(html);
    const afterImg = dropUnresolvableImages(cut1.head);
    const cut2 = throughLastGt(afterImg);
    const afterMedia = dropUnresolvableAvMedia(cut2.head);
    const cut3 = throughLastGt(afterMedia);
    const result = replace.call(this, cut3.head) as { html: string };
    result.html += cut3.tail + cut2.tail + cut1.tail;
    return result;
  };
  proto.findTocChapter = function (referenceStr: string) {
    const chapter = findTocChapter.call(this, referenceStr);
    if (!chapter) return chapter;
    const text = repairTocFragment(chapter.text);
    return text === undefined ? undefined : { ...chapter, text: flattenTocAnchors(text) };
  };
  proto.parseNavMap = function (children: TocNode[] | undefined, toc: unknown[]) {
    /* A `<wrapper>` holding only text or comments parses to a string, so it has
       no `children`: there is no TOC to read. */
    if (!Array.isArray(children)) return;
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
