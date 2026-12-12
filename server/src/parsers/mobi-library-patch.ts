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
     is repaired to well-formed XML — only when it needed repair.
   - a TOC anchor with no attributes at all: `parseNavMap` reads
     `a.$.filepos` off `undefined`. It gets an empty attribute bag, which is
     exactly what an anchor carrying only an `href` already gets.

   Each patch is a no-op on an input the library already accepts (a chunk
   that parsed never opened with a closer; a tag that resolved always had a
   recindex; an anchor that parsed always had attributes), so books that
   import today produce byte-identical output at every extractor version.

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

/** Repair a TOC chunk to well-formed XML, or return it untouched when it needs
    no repair. Every repair here answers a strict-XML violation, so a chunk the
    library already accepted is never altered. */
export function repairTocFragment(html: string): string {
  let repaired = false;
  const stack: string[] = [];
  const out = html
    .replace(/<!--[\s\S]*?-->|<[!?][^>]*>/g, () => ((repaired = true), ''))
    .replace(/<(\/?)([A-Za-z][\w:.-]*)([^<>]*?)(\/?)>|<|&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/gi, (m, closer, name, attrs, selfClose) => {
      if (m === '<' || m === '&') {
        repaired = true;
        return m === '<' ? '&lt;' : '&amp;';
      }
      const lower = String(name).toLowerCase();
      if (closer) {
        const at = stack.map((t) => t.toLowerCase()).lastIndexOf(lower);
        if (at < 0) {
          repaired = true;
          return '';
        }
        const inner = stack.splice(at).reverse();
        if (inner.length > 1) repaired = true;
        return inner.map((t) => `</${t}>`).join('');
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
      stack.push(String(name));
      return `<${name}${attrText}>`;
    });
  if (stack.length) repaired = true;
  return repaired ? out + stack.reverse().map((t) => `</${t}>`).join('') : html;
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
    return;
  }
  const { replace, findTocChapter, parseNavMap } = proto as MobiProto;
  proto.replace = function (html: string) {
    return replace.call(this, dropUnresolvableMedia(html));
  };
  proto.findTocChapter = function (referenceStr: string) {
    const chapter = findTocChapter.call(this, referenceStr);
    return chapter ? { ...chapter, text: repairTocFragment(chapter.text) } : chapter;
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
  patching ??= applyPatches(scratchDir).catch(() => undefined);
  return patching;
}
