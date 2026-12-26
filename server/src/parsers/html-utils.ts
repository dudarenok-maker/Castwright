/* Shared HTML helpers for the EPUB and MOBI parsers. Both formats expose
   chapter bodies as HTML strings, so the strip / heading-extract / generic-
   chapter-label logic is identical between them. */

import { readingCovers, REPEAT_MARK, UNREADABLE_RE } from '../util/cjk.js';
import { decodeHTMLStrict } from 'entities';
import { APOS, tagHtmlEmphasis } from './audio-tags.js';
import { nonEnglishHeadingLexicon } from '../tts/language-registry.js';

/* Decode numeric character references — both hex (`&#x27;`) and decimal
   (`&#39;`). EPUB serializers very commonly emit the HEX apostrophe
   `&#x27;`; decoding only the named set plus the decimal `&#39;` left the
   hex form literal in the parsed source text, which silently broke
   evidence-quote matching: every apostrophe-bearing quote failed the
   verifier's substring check, so a speaker whose evidence all carried
   apostrophes lost the cast entirely and his lines folded to the narrator
   (the Coalfall / Master Oduvan regression, 2026-06-09). Invalid or out-of-
   range references are left untouched rather than dropped. `upperX` (extractor
   version 3+) also accepts the uppercase `&#X..;` spelling — the `x` is
   case-insensitive in HTML — which earlier versions leave literal. */
export function decodeNumericEntities(s: string, upperX = false): string {
  return s
    .replace(upperX ? /&#[xX]([0-9a-fA-F]+);/g : /&#x([0-9a-fA-F]+);/g, (m, hex) => codePointOr(m, parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (m, dec) => codePointOr(m, parseInt(dec, 10)));
}

export function codePointOr(original: string, codePoint: number): string {
  if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return original;
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return original;
  }
}

/* Decode the COMPLETE HTML5 named-entity set. #2310.

   The previous five (`&nbsp; &lt; &gt; &quot; &amp;`) were the XML predefined
   set plus `&nbsp;`, introduced whole in the first server commit (a922c075) as
   the standard "unescape XML" idiom — never a curated judgement about which
   entities are safe to decode in prose, and never widened on purpose.
   Everything it missed (`&ndash;` `&mdash;` `&eacute;` `&rsquo;` `&laquo;`
   `&hellip;` `&apos;` …) survived into body text AND chapter titles and was
   READ ALOUD VERBATIM by the TTS engine.

   Three deliberate constraints, all load-bearing — see
   docs/superpowers/specs/2026-08-13-entity-decode-layer-design.md:

   1. `decodeHTMLStrict`, not `decodeHTML`. The latter honours HTML5's legacy
      semicolon-less references and would turn `Fish &notice this` into
      `Fish ¬ice this` and `Copyright &copy 2026` into `Copyright © 2026`.
      Requiring the semicolon leaves `AT&T` / `Smith & Sons` alone.
   2. Scoped to NAMED references by regex. Called on a whole string,
      `decodeHTMLStrict` would also take the numeric ones — and it maps
      out-of-range references to U+FFFD, breaking `decodeNumericEntities`'s
      contract above (and U+FFFD is not stripped before synthesis). Numerics
      stay that function's job, and callers run it afterwards.
   3. U+00A0 folds to a plain space. `&nbsp;` yielded U+0020 before #2310 and
      must keep doing so; folding the CHARACTER rather than the spelling also
      covers aliases such as `&NonBreakingSpace;`. Callers must run this
      BEFORE `decodeNumericEntities` so `&#160;` still yields U+00A0 as it did
      (constraint 3's OWN fold runs before that call, so it never touches the
      numeric form). Because the fold runs over the WHOLE string rather than
      only its own regex's matches, it also folds a source-literal U+00A0
      byte that was never a decoded entity at all — common in French EPUBs —
      to U+0020 too, which is new and wider than "preserve `&nbsp;`'s
      meaning" strictly requires. Downstream impact is benign:
      `src/tts/normalize/classifiers.ts` already treats U+00A0 as space.

   A leftmost `replace` does not rescan its own output, so `&amp;lt;` yields
   `&lt;` rather than double-unescaping to `<`. */
export function decodeNamedEntities(s: string): string {
  return s
    .replace(/&[a-zA-Z][a-zA-Z0-9]*;/g, (m) => decodeHTMLStrict(m))
    .replace(/\u00a0/g, ' ');
}

/* #5512 — an empty (or whitespace-only) block element between a decorative
   first letter and the rest of its word. Matches only that shape: the lookbehind
   wants a single letter that is the first letter of its inline run (only
   whitespace, punctuation and inline tags before it, back to a block tag or the
   start, so a one-letter WORD such as `Part I` or `a` is not a drop cap) and the
   lookahead a letter, or an apostrophe (literal or entity, `APOS`) and a letter
   (`R’hllor`), again past any inline tags. The opener must not be self-closed
   (`<div/>` has no closer of its own, `[^>]*` alone would swallow the parent's). */
const BLOCK_TAGS = 'div|li|blockquote|h[1-6]|dd|dt|section|article';
const INLINE_TAG = `<\\/?(?!(?:${BLOCK_TAGS}|p|br|hr|ul|ol|table|tr|td|th|body)\\b)[a-z][^>]*>`;
/* `APOS` plus the hex spelling of U+0027 it does not list (the book may use any). */
const SPACER_APOS = `(?:${APOS}|&#x0*27;)`;
const SPACER_LOOKAHEAD = `(?=(?:${INLINE_TAG})*${SPACER_APOS}?\\p{L})`;
/* The pattern is split at the opener's name so the part that scans forward can be
   shared (#5708). Written as one expression it was
   `<(B)\b[^>]*(?<!\/)>\s*<\/\1\s*>` + SPACER_LOOKAHEAD, and `[^>]*` made every
   `<div` of a run with no `>` after it scan to the end of the text. Whether the
   rest matches depends only on the first `>` after the name and on the name, so
   `removeInWordSpacers` computes it once per `>` and name. */
const SPACER_HEAD_RE = new RegExp(
  `(?=<(?:${BLOCK_TAGS})\\b)(?<=(?<!\\p{L}(?:\\s|${INLINE_TAG}|[^<>\\p{L}\\s])*)\\p{L}(?:${INLINE_TAG})*)` +
    `<(${BLOCK_TAGS})\\b`,
  'giu',
);
/* The rest of the pattern for one tag name, lowercased (the `i` flag folds the other
   spellings, so the 1,888 spellings cost 14 keys, not 1,888: one per block-tag name, plus
   one because `ſ` is already lowercase and keys its own): the
   backreference `\1` and a literal copy of the name fold case the same way. */
const spacerTailRes = new Map<string, RegExp>();
function spacerTailRe(name: string): RegExp {
  let re = spacerTailRes.get(name);
  if (!re) {
    re = new RegExp(`\\s*<\\/${name}\\s*>${SPACER_LOOKAHEAD}`, 'yiu');
    spacerTailRes.set(name, re);
  }
  return re;
}

/* Deletes every match of the pattern the two parts above make up (head, then
   the first `>` after the name not preceded by `/`, then `tail`), as one
   `html.replace(pattern, '')` would, and with the same output. */
function removeInWordSpacers(html: string): string {
  const head = SPACER_HEAD_RE;
  head.lastIndex = 0;
  let out = '';
  let copied = 0;
  let gt = -2; // first `>` at or after the current opener's name; -1: there is none
  const tails = new Map<string, number>(); // name -> end of the spacer, or -1, for that `>`
  for (let m = head.exec(html); m; m = head.exec(html)) {
    const at = m.index;
    const nameEnd = at + 1 + m[1].length;
    if (gt < nameEnd) {
      gt = html.indexOf('>', nameEnd);
      tails.clear();
    }
    if (gt < 0) break;
    let end = -1;
    if (html.charCodeAt(gt - 1) !== 47 /* / */) {
      const key = m[1].toLowerCase();
      const known = tails.get(key);
      if (known === undefined) {
        const tail = spacerTailRe(key);
        tail.lastIndex = gt + 1;
        const tm = tail.exec(html);
        end = tm ? gt + 1 + tm[0].length : -1;
        tails.set(key, end);
      } else {
        end = known;
      }
    }
    if (end < 0) {
      head.lastIndex = at + 1;
      continue;
    }
    out += html.slice(copied, at);
    copied = end;
    head.lastIndex = end;
  }
  return copied === 0 ? html : out + html.slice(copied);
}

/* Runs `re` over the text up to its last `>` only and appends the rest as is.
   Both patterns used below end at a `>`, so nothing can match after the last
   one and the output is identical; but a `<` run with no `>` after it (a
   chapter's last paragraph, once `</p>` and `</body>` are gone) was otherwise
   scanned to the end of the text from every `<` (#5662). */
function replaceUpToLastGt(s: string, re: RegExp, replacement: string): string {
  const lastGt = s.lastIndexOf('>');
  return lastGt < 0 ? s : s.slice(0, lastGt + 1).replace(re, replacement) + s.slice(lastGt + 1);
}

/* Version 2+ replaces each newline and the non-newline whitespace on both sides
   of it with one newline; version 1 removes the spaces and tabs before each
   newline. Same output as the two regexes this replaced, but a newline-free
   whitespace run made them rescan the run from every character (#5708). The
   non-newline whitespace class is exactly what `trim` removes, so each piece
   between newlines is trimmed on the side(s) that touch one; with no newline
   there is nothing to do. */
function collapseSpaceAroundNewlines(s: string, bothSides: boolean): string {
  const parts = s.split('\n');
  const last = parts.length - 1;
  if (last === 0) return s;
  for (let i = 0; i <= last; i++) {
    const piece = parts[i];
    if (bothSides) {
      parts[i] = i === 0 ? piece.trimEnd() : i === last ? piece.trimStart() : piece.trim();
    } else if (i < last) {
      let end = piece.length;
      while (end > 0 && (piece.charCodeAt(end - 1) === 32 || piece.charCodeAt(end - 1) === 9)) end--;
      if (end < piece.length) parts[i] = piece.slice(0, end);
    }
  }
  return parts.join('\n');
}

/* Strip HTML tags from a chapter body, decode common entities, and convert
   block-level breaks to plain-text newlines. Folds `<em>/<i>/<strong>/<b>`
   into a leading `[emphatic] ` tag via tagHtmlEmphasis before stripping so the
   audio-tag information survives the strip; from version 3 (#5563) a word the
   element opens inside is rejoined with the tag before it.

   `extractorVersion` is version-gated: see `parsers/version.ts`. At version 2+
   (#4217) the named block closers `</div>`, `</li>`, `</blockquote>`,
   `</h1>`-`</h6>`, `</dd>`, `</dt>`, `</section>` and `</article>` become
   paragraph breaks (a blank line, like `</p>`), and the final whitespace trim
   strips any non-newline whitespace (spaces, tabs, CR, U+00A0) on both sides
   of every newline, so nested blocks collapse to single paragraph breaks with
   no empty or indented paragraphs. Opening tags still add no break. From
   version 3 an empty (or whitespace-only) block element is deleted first ONLY
   where it sits inside a word (a lone first letter of its run before it, a letter
   or an apostrophe, literal or entity such as `&#x2019;`, and a letter after it,
   inline tags allowed in between), so a
   spacer between a decorative first letter and the rest of its word no longer
   splits the word into its own paragraph (#5512). Any other empty block keeps
   its closer's paragraph break: it can be the only thing separating two
   inline text runs (a Calibre table-of-contents `<li></li>`), and a
   self-closed `<div/>` is never matched. Below 2 the code path is
   exactly the version-1 behaviour. */
export function stripHtml(html: string, extractorVersion: number): string {
  /* #5512 — before tagHtmlEmphasis too, so an emphasis element can rejoin a
     letter across the spacer. */
  const source = extractorVersion >= 3 ? removeInWordSpacers(html) : html;
  let s = tagHtmlEmphasis(source, extractorVersion).replace(/<\s*br\s*\/?>/gi, '\n');
  /* #1679 — <hr> is the most common EPUB/MOBI scene-break glyph; the generic
     <[^>]+> strip below would erase it. Emit the canonical word-free line
     with surrounding blank lines so the later \n{3,}->\n\n collapse leaves it
     a standalone paragraph unit rather than gluing it to adjacent prose. */
  s = replaceUpToLastGt(s, /<\s*hr\s*[^>]*\/?>/gi, '\n\n* * *\n\n').replace(/<\/p>/gi, '\n\n');
  if (extractorVersion >= 2) {
    s = s.replace(/<\/\s*(?:div|li|blockquote|h[1-6]|dd|dt|section|article)\s*>/gi, '\n\n');
  }
  // Replace-until-stable: a single `<[^>]+>` pass can leave a reconstructed tag.
  let prev: string;
  do {
    prev = s;
    s = replaceUpToLastGt(s, /<[^>]+>/g, '');
  } while (s !== prev);
  s = decodeNamedEntities(s);
  return collapseSpaceAroundNewlines(decodeNumericEntities(s, extractorVersion >= 3), extractorVersion >= 2)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* #6245 — Japanese ruby (furigana). The parsers apply this from extractor
   version 9, before the title is read, so the narrator gets the base text once.
   Kana is the test for "Japanese": a Chinese chapter's pinyin ruby is left
   alone. One forward pass over the ruby tags, so hostile input stays linear
   (#5708): no regex here scans ahead for a closer. */
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LATIN_RE = /[\p{Script=Latin}\p{Nd}!-~]/u;
const RUBY_TAG_RE = /<(\/?)(ruby|rtc|rt|rp|rb)(?=[\s/>])/giy;

interface RubyTag {
  name: string;
  closing: boolean;
  selfClosed: boolean;
  start: number;
  end: number;
}

function findRubyTags(html: string): RubyTag[] {
  const tags: RubyTag[] = [];
  let gt = -1; // first `>` at or after the current tag's name
  for (let lt = html.indexOf('<'); lt >= 0; lt = html.indexOf('<', lt + 1)) {
    RUBY_TAG_RE.lastIndex = lt;
    const m = RUBY_TAG_RE.exec(html);
    if (!m) continue;
    const nameEnd = lt + m[0].length;
    if (gt < nameEnd) gt = html.indexOf('>', nameEnd);
    if (gt < 0) break;
    tags.push({
      name: m[2].toLowerCase(),
      closing: m[1] === '/',
      selfClosed: html[gt - 1] === '/',
      start: lt,
      end: gt + 1,
    });
  }
  return tags;
}

/* HTML's own whitespace only: an ideographic space is text. */
function trimHtmlSpace(s: string): string {
  const isSpace = (c: string): boolean => ' \t\r\n\f'.includes(c);
  let from = 0;
  let to = s.length;
  while (from < to && isSpace(s[from])) from++;
  while (to > from && isSpace(s[to - 1])) to--;
  return s.slice(from, to);
}

/* A base that holds an image, or a character that stands for one the file cannot
   encode, cannot be read. Its reading takes its place when `readingCovers` says so;
   otherwise base and reading both stay, or the words around the gap would be lost. */
const IMAGE_TAG_RE = /<(?:img|image|svg)(?=[\s/>])/i;
const SVG_IMAGE_RE = /<image(?=[\s/>])/i;
/* The alt text or gaiji file of the repeat mark `二の字点`. */
const REPEAT_IMAGE_RE = /二の字点|1-0?2-22/;
const LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
const HTML_TAG_RE = /<[^<>]*>/g;
const HTML_SPACE = ' \t\r\n\f';

const textOf = (html: string): string =>
  decodeNumericEntities(decodeNamedEntities(html.replace(HTML_TAG_RE, '')));

/* `base` as the cover check counts it: its text, with one character for each image.
   An `<svg>` around an `<image>` is one picture. */
function visibleBase(base: string): string {
  const inSvg = SVG_IMAGE_RE.test(base);
  const marked = base.replace(HTML_TAG_RE, (tag) => {
    if (!IMAGE_TAG_RE.test(tag) || (inSvg && /^<svg/i.test(tag))) return tag;
    return REPEAT_IMAGE_RE.test(tag) ? REPEAT_MARK : '※';
  });
  return textOf(marked).replace(/[ \t\r\n\f]+/g, '');
}

/* `base` with `reading` where its first text or image was. Its other tags stay. */
function readingInPlaceOf(base: string, reading: string): string {
  const parts = base.split(/(<[^<>]*>)/); // text at even indexes, tags at odd ones
  let at = parts.findIndex((p, i) => (i % 2 ? IMAGE_TAG_RE.test(p) : trimHtmlSpace(p) !== ''));
  if (at < 0) at = 0;
  return parts.map((p, i) => (i === at ? reading : i % 2 ? p : '')).join('');
}

/* One `<ruby>…</ruby>`, `tags[first]` to `tags[last]`, without its readings. The
   `ruby` and `rb` tags go too: `extractFirstHeading` turns a tag into a space,
   which would split the word in a title. `lead` and `trail` say that white space
   stood before or after a Latin word at the element's edge. */
function rubyBaseText(
  html: string,
  tags: RubyTag[],
  first: number,
  last: number,
): { text: string; lead: boolean; trail: boolean } {
  /* An `<rtc>` with its own `</rtc>` swallows the `<rt>`s inside it. Without
     one it ends at the next part, like `<rt>`. Read backwards, once. */
  const closedRtc = new Set<number>();
  let closerAhead = false;
  for (let i = last; i >= first; i--) {
    const { name, closing } = tags[i];
    if (name === 'rtc') {
      if (!closing && closerAhead) closedRtc.add(i);
      closerAhead = closing;
    } else if (name === 'rb' || name === 'ruby') {
      closerAhead = false;
    }
  }

  let out = '';
  /* The last visible character of `out`, and whether white space followed it. */
  let prev = '';
  let spaced = false;
  let lead = false;
  const emit = (raw: string): void => {
    if (raw === '') return;
    const text = trimHtmlSpace(raw);
    const visible = text.replace(HTML_TAG_RE, '');
    spaced ||= HTML_SPACE.includes(raw[0]);
    /* White space between kanji or kana goes; between two Latin words it is theirs. */
    if (visible) {
      if (!prev) lead = spaced && LATIN_RE.test(visible[0]);
      else if (spaced && LATIN_RE.test(prev) && LATIN_RE.test(visible[0])) out += ' ';
      prev = visible[visible.length - 1];
      spaced = false;
    }
    out += text;
    spaced ||= HTML_SPACE.includes(raw[raw.length - 1]);
  };

  /* A part of the element: base text and the reading that follows it. `second` is a
     reading layer in `<rtc>`, used when there is no other. */
  let base: { chunk: string; inRb: boolean }[] = [];
  /* Where the part starts in `html`, for a part that stays as it is. */
  let from = tags[first].end;
  let reading = '';
  let second = '';
  let readingClosed = false;
  /* An `<rt>` or `<rtc>` ends the part, also an empty one: its base has no reading. */
  let hasReadingTag = false;
  /* Whether anything in the element can be read without its readings. */
  let anyBase = false;
  const readings: string[] = [];
  const flush = (end: number): void => {
    const said = trimHtmlSpace(reading || second);
    const chunks = base.map((b) => trimHtmlSpace(b.chunk));
    /* With `<rb>`, only what is inside it has the reading: the text outside stays. */
    const inRb = base.map((b, i) => b.inRb && chunks[i] !== '');
    const hasRb = inRb.includes(true);
    const target = hasRb ? chunks.filter((_, i) => inRb[i]).join('') : chunks.join('');
    const visible = visibleBase(target);
    const unreadable = UNREADABLE_RE.test(visible);
    if (!unreadable || !LETTER_OR_NUMBER_RE.test(textOf(said))) base.forEach((b) => emit(b.chunk));
    else if (!readingCovers(visible, said)) emit(html.slice(from, end));
    else if (!hasRb) emit(readingInPlaceOf(target, said));
    else {
      const at = inRb.indexOf(true);
      base.forEach((b, i) => emit(i === at ? readingInPlaceOf(target, said) : inRb[i] ? '' : b.chunk));
    }
    anyBase ||= unreadable || trimHtmlSpace(textOf(chunks.join(''))) !== '';
    if (said) readings.push(said);
    base = [];
    reading = second = '';
    readingClosed = false;
    hasReadingTag = false;
  };

  let inReading = false;
  let inRtc = false;
  let inRb = false;
  for (let i = first; i < last; i++) {
    const tag = tags[i];
    if (tag.name === 'rtc') {
      inRtc = closedRtc.has(i);
      inReading = !tag.closing && !tag.selfClosed;
    } else if (tag.name === 'rt' || tag.name === 'rp') {
      inReading = inRtc || (!tag.closing && !tag.selfClosed);
    } else {
      inRtc = false;
      inReading = false;
      /* The outer reading of a double-sided ruby is not added to the inner one. */
      if (tag.name === 'ruby' && tag.closing && (reading || second)) readingClosed = true;
    }
    hasReadingTag ||= (tag.name === 'rt' || tag.name === 'rtc') && !tag.closing;
    inRb = tag.name === 'rb' && !tag.closing && !tag.selfClosed;
    const chunk = html.slice(tag.end, tags[i + 1].start);
    if (inReading) {
      if (readingClosed || (tag.name === 'rp' && !tag.closing)) continue;
      if (inRtc || tag.name === 'rtc') second += trimHtmlSpace(chunk);
      else reading += trimHtmlSpace(chunk);
      continue;
    }
    if (hasReadingTag && (textOf(trimHtmlSpace(chunk)) !== '' || IMAGE_TAG_RE.test(chunk))) {
      flush(tag.end);
      from = tag.end;
    }
    base.push({ chunk, inRb });
  }
  flush(tags[last].start);
  /* No base at all: the readings are all the element says, as below version 9. */
  const said = readings.join('');
  if (!anyBase && LETTER_OR_NUMBER_RE.test(textOf(said))) out += said;
  return { text: out, lead, trail: spaced && LATIN_RE.test(prev) };
}

/* Returns the chapter HTML without the `<rt>`, `<rp>` and `<rtc>` of its
   `<ruby>` elements. A `<ruby>` without `</ruby>`, and everything outside a
   `<ruby>`, stays as it is. */
export function stripRubyReadings(html: string): string {
  if (!KANA_RE.test(html)) return html;
  const tags = findRubyTags(html);
  const openers: number[] = [];
  const pairs: [number, number][] = [];
  tags.forEach((tag, i) => {
    if (tag.name !== 'ruby' || tag.selfClosed) return;
    if (!tag.closing) {
      openers.push(i);
      return;
    }
    const first = openers.pop();
    if (first === undefined) return;
    // A pair around earlier pairs replaces them.
    while (pairs.length && pairs[pairs.length - 1][0] > first) pairs.pop();
    pairs.push([first, i]);
  });
  let out = '';
  let copied = 0;
  let lastChar = '';
  for (const [first, last] of pairs) {
    const between = html.slice(copied, tags[first].start);
    const { text, lead, trail } = rubyBaseText(html, tags, first, last);
    copied = tags[last].end;
    const before = between ? between[between.length - 1] : lastChar;
    let add = lead && before !== '' && !HTML_SPACE.includes(before) ? ` ${text}` : text;
    if (trail && !HTML_SPACE.includes(html[copied] ?? ' ')) add += ' ';
    out += between + add;
    lastChar = add ? add[add.length - 1] : before;
  }
  return out + html.slice(copied);
}

/* The inner HTML of the first `<h1>`-`<h3>`, however long: with its readings a heading
   can pass the 400 characters `findFirstHeading` reads. One search each for the
   opener, its `>` and the closer, so it stays linear. */
function firstHeadingInner(html: string): string | null {
  const open = /<h[1-3]/i.exec(html);
  if (!open) return null;
  const gt = html.indexOf('>', open.index);
  if (gt < 0) return null;
  const close = /<\/h[1-3]>/gi;
  close.lastIndex = gt + 1;
  const c = close.exec(html);
  return c ? html.slice(gt + 1, c.index) : null;
}

/* #6245 — a contents-list label is plain text, so it can hold the readings run into the
   words. When it is the heading's own text, the same heading in the cleaned chapter
   replaces it.
   `html === cleaned` (every version below 9) leaves the label alone. */
export function labelWithoutReadings(label: string, html: string, cleaned: string): string {
  if (!label || html === cleaned) return label;
  const inner = firstHeadingInner(html);
  if (inner === null) return label;
  const squash = (s: string): string => s.replace(/\s+/g, '');
  const raw = headingText(inner);
  const heading = headingText(firstHeadingInner(cleaned) ?? '');
  const fits = heading !== '' && heading.length <= 200;
  return fits && raw !== heading && squash(raw) === squash(label) ? heading : label;
}

/* The first heading is what `/<h[1-3][^>]*>([\s\S]{0,400}?)<\/h[1-3]>/i` matched:
   an opener `<h1`..`<h3`, the first `>` after it, then the nearest closer within
   400 characters of that `>`. That depends on the `>` and not on the opener, so
   every opener sharing one `>` shares the answer, and a run of unterminated
   `<h1` was rescanned to the end from each of them (#5708). */
const HEADING_OPEN_RE = /<h[1-3]/gi;
const HEADING_CLOSE_RE = /<\/h[1-3]>/i;
function findFirstHeading(html: string): { start: number; end: number; inner: string } | null {
  const open = HEADING_OPEN_RE;
  open.lastIndex = 0;
  let gt = -2; // the first `>` after the last opener that failed
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const from = m.index + 3;
    if (gt >= from) continue; // same `>` as an opener that already failed
    gt = html.indexOf('>', from);
    if (gt < 0) return null; // no `>` for this opener means none for any later one
    const window = html.slice(gt + 1, gt + 406); // 400 characters plus the 5-character closer
    const c = HEADING_CLOSE_RE.exec(window);
    if (c) return { start: m.index, end: gt + 1 + c.index + c[0].length, inner: window.slice(0, c.index) };
  }
  return null;
}

/* A heading's inner HTML as one line of text. */
const headingText = (inner: string): string =>
  decodeNumericEntities(decodeNamedEntities(replaceUpToLastGt(inner, /<[^>]+>/g, ' ')))
    .replace(/\s+/g, ' ')
    .trim();

/* Pull the first h1/h2/h3 text from chapter HTML so we have a fallback
   when the NCX / spine title is missing or generic. Strips inline tags
   (`<em>`, `<strong>`, `<span>`) from the heading text and collapses
   whitespace. Returns null when no heading is present: the heading's text
   (between its tags) is at most 400 characters, but the document before it is
   not bounded. */
export function extractFirstHeading(html: string): string | null {
  const m = findFirstHeading(html);
  if (!m) return null;
  const raw = headingText(m.inner);
  if (raw.length === 0 || raw.length > 200) return null;
  return raw;
}

/* Remove the chapter's leading title heading from its HTML body when that
   heading's text is already represented in the resolved chapter title.

   Why: `extractFirstHeading` promotes the first <h1-3> to the chapter title,
   which synthesise-chapter speaks as a "title beat" before the body. But
   `stripHtml` flattens the WHOLE document — including that heading — so the
   same words also lead the body and get spoken a second time (the EPUB/MOBI
   duplicate-chapter-name bug). Stripping that one element before stripHtml
   leaves the title spoken exactly once.

   Conservative by design: it strips ONLY when the resolved title contains the
   heading text (whole-word, case/punctuation-insensitive). A heading carrying
   content the title doesn't cover — e.g. NCX title "The Arrival" beside a body
   <h1>"Part One: Beginnings"> — is left in the body so no prose is lost. */
function normaliseForTitleMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function stripTitleHeading(html: string, resolvedTitle: string): string {
  const heading = extractFirstHeading(html);
  if (!heading) return html;
  const t = ` ${normaliseForTitleMatch(resolvedTitle)} `;
  const h = ` ${normaliseForTitleMatch(heading)} `;
  if (h.trim().length === 0 || !t.includes(h)) return html;
  // Removes only the first heading — the same element extractFirstHeading just matched.
  const m = findFirstHeading(html)!;
  return html.slice(0, m.start) + html.slice(m.end);
}

/* "Chapter 1" / "Chapter IV" / "Chapter Twelve" / "Capítulo 3" / "Глава 2" etc.
   with nothing else. Used to detect generic NCX titles that should be augmented
   with the body's <h1>. Mirrors the bare-numbered-heading test in text.ts but
   self-contained here to keep the parsers loosely coupled.

   seam 3b (fs-41/fs-50): non-English chapter keywords and number words are
   pulled from the language-registry union so any new language only needs a
   `headingLexicon` entry in the registry. English stays inline. */
const _NE = nonEnglishHeadingLexicon();
const _NCX_KEYWORDS = ['chapter', ..._NE.keywords].join('|');
const _NCX_EN_NUMBERS =
  'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|' +
  'thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|' +
  'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred';
const _NCX_NUMBERS = [_NCX_EN_NUMBERS, ..._NE.numberWords].join('|');
export const GENERIC_NCX_RE = new RegExp(
  `^(?:${_NCX_KEYWORDS})\\s+(?:[ivxlcdm\\d]+|(?:${_NCX_NUMBERS})(?:[-\\s](?:${_NCX_NUMBERS}))?)\\s*$`,
  'iu',
);
