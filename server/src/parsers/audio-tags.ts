/* Shared audio-tag vocabulary + parser-side detectors. Inline bracketed tags
   like `[whispers]` ride along inside `sentence.text` from analysis through to
   the TTS provider. This file is the single source of truth for the parser
   layer; `src/lib/audio-tags.ts` mirrors AUDIO_TAGS for the UI. */

import {
  straightSingleRuns,
  usesStraightSingleQuotes,
} from '../analyzer/dialogue-structure/straight-single.js';

export const AUDIO_TAGS = [
  'emphatic',
  'shouting',
  'whispers',
  'laughs',
  'sighs',
  'excited',
  'hesitant',
] as const;
export type AudioTag = (typeof AUDIO_TAGS)[number];

const ANY_TAG = `\\[(?:${AUDIO_TAGS.join('|')})\\]`;
/* #6593 — any tags the importer put in front of a dash (`[emphatic] – Привет`), as the
   source of a pattern. */
export const AUDIO_TAG_RUN = `(?:${ANY_TAG}\\s*)*`;
/* #6708 — the one definition of what goes when a tag is removed: the tag with the one
   space the importer put behind it, so that the text's own spaces stay. Two more cases:
   a line holding only tags goes with its line break, and a tag typed before a closing
   quote (`know [sighs]”`) takes the space in front of it. No other line break goes. */
export const AUDIO_TAG_CUT_RE = new RegExp(
  [
    `^(?:[^\\S\\n]*${ANY_TAG})+[^\\S\\n]*(?:\\n|$)`,
    `(?<=\\S)[^\\S\\r\\n]+${ANY_TAG}(?=["”»“」』'’](?:$|\\s|[,;:!?)\\]。、，！？」』]|\\.(?!\\.)|(?<=[”’」』])[—–-]))`,
    `${ANY_TAG}[^\\S\\r\\n]?`,
  ].join('|'),
  'gimu',
);

/* `text` without the tags. Not the TTS `stripAudioTags` (tts/text-normalize.ts), which
   collapses all whitespace. */
export function stripAudioTagsKeepingLines(text: string): string {
  return text.replace(AUDIO_TAG_CUT_RE, '');
}

/* Dialogue-wrapping quotes across English + Latin-script + Cyrillic + CJK
   books. A monolingual manuscript contains only its own pair, so the union
   is safe.
   Opens: “ (straight) “ (smart) « (ES/FR/RU guillemet) „ (DE low-9)
   「 (zh/ja corner bracket) 『 (zh/ja double corner bracket, nested/emphasis).
   Closes: “ (straight) “ (smart) » (guillemet) “ (DE high-6 = also EN open;
   safe for monolingual — the scanner closes on the first closer after an
   open) 」 (zh/ja corner bracket close) 』 (zh/ja double corner bracket
   close). From extractor version 3 (#5564) the scan also stops at a paragraph
   break (a blank line, which may hold spaces): an unclosed quote ends there
   and pairing restarts in the next paragraph. A single newline is a soft wrap
   inside a paragraph and does not stop it.
   NOTE (fs-59 W3 scope): this only makes a tag/cue INSIDE 「…」/『…』 findable
   by the quote-span scanner. It does NOT add fullwidth-punctuation triggers
   (！？。…) to the detectors below — tagExcitedDialog/tagShoutingDialog/
   tagHesitantDialog still key off ASCII `!`/caps/`…`/`..`. Fullwidth-cue
   detection is a deferred nice-to-have, not an fs-59 acceptance item. */
const QUOTE_OPENS = '"“«„「『';
const QUOTE_CLOSES = '"”»“」』';

/* Already-tagged-at-the-start check. Lets every detector be idempotent and
   keeps later detectors from stacking a second tag onto something an
   earlier detector already labelled (`[shouting] HELP!` shouldn't also
   pick up `[excited]`). */
const LEADING_TAG_RE = /^\s*\[[a-z]+\]/i;

/* A run is "all caps" if it has at least 2 consecutive uppercase letters
   and either:
   - ≥ 4 letters total (catches multi-word shouts: "HELP ME!", "GET OUT!"), or
   - ≥ 2 letters total AND contains a `!` (catches short shouts: "NO!", "GO!").
   Without the `!` guard, two-letter all-caps words like "OK" or initialisms
   like "AC" would false-trigger. */
function isShoutingRun(s: string): boolean {
  const letters = s.replace(/[^\p{L}]/gu, '');
  if (letters.length < 2) return false;
  if (letters !== letters.toUpperCase()) return false;
  if (!/\p{Lu}{2,}/u.test(s)) return false;
  if (letters.length >= 4) return true;
  return s.includes('!');
}

/* Title-case a shouted run so the TTS engine reads it as words, not letters.
   Preserves punctuation and whitespace; only lowercases run-internal letters
   after the first letter of each word. */
function denormaliseShouting(s: string): string {
  return s.replace(/(\p{Lu})([\p{Lu}']+)/gu, (_m, head, tail) => head + tail.toLowerCase());
}

/* Walk a string and call `transform(inner)` for each quote span. The
   transform returns the (possibly rewritten) inner contents; everything
   between quotes — and the quote characters themselves — is preserved
   verbatim. Used by all three quote-aware detectors so they share the
   same scanner behaviour (unterminated quotes, smart vs straight quotes,
   nested punctuation). `extractorVersion` is the book's (`version.ts`).
   From version 10 (#6321) a text that prints its speech in `'…'`, by the structure
   engine's own test, has those quotations transformed too. The mark that opens first
   wins, so nothing nested is read twice. The parser reads one line at a time, so a
   double mark that is not closed on its own line hides no single quotation. */
function rewriteQuoteSpans(
  text: string,
  transform: (inner: string) => string,
  extractorVersion: number,
): string {
  // Where each straight single quotation opens, and where it closes.
  const singles = new Map<number, number>();
  // Version 10 read no single marks in a text holding a curly or angle opening mark.
  if (
    extractorVersion >= 10 &&
    (extractorVersion >= 11 || !/[“‘«]/u.test(text)) &&
    usesStraightSingleQuotes(text)
  ) {
    let lineStart = 0;
    for (const line of text.split('\n')) {
      for (const run of straightSingleRuns(line)) {
        singles.set(lineStart + run.start, lineStart + run.end - 1);
      }
      lineStart += line.length + 1;
    }
  }
  // Closing marks of double quotations passed over below.
  const spent = new Set<number>();
  const opensSingleIn = (from: number, to: number) =>
    [...singles.keys()].some((open) => open > from && open < to);
  // Version 3+ (#5564): a paragraph break ends the scan. An ASCII `"` opens AND
  // closes, so one stray quote would otherwise invert pairing for the rest of
  // the chapter.
  const stopsAtBreak = extractorVersion >= 3;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const singleClose = singles.get(i);
    if (singleClose !== undefined) {
      out += ch + transform(text.slice(i + 1, singleClose)) + text[singleClose];
      i = singleClose + 1;
      continue;
    }
    // Among single marks, a `"` glued to what is before it closes a quotation.
    const gluedDouble =
      singles.size > 0 && ch === '"' && i > 0 && !/[\s([{\]—–\-…*_']/u.test(text[i - 1]);
    if (!QUOTE_OPENS.includes(ch) || gluedDouble || spent.has(i)) {
      out += ch;
      i++;
      continue;
    }
    let j = i + 1;
    while (
      j < text.length &&
      !QUOTE_CLOSES.includes(text[j]) &&
      !(stopsAtBreak && isParagraphBreakAt(text, j))
    ) {
      j++;
    }
    const inner = text.slice(i + 1, j);
    const closer = j < text.length && QUOTE_CLOSES.includes(text[j]) ? text[j] : '';
    // A mark not closed on its own line must not hide what a later line quotes.
    if ((!closer || inner.includes('\n')) && opensSingleIn(i, j)) {
      // The closer here may stand behind a `'` or a dash, where an opener can too.
      if (closer && /\S/.test(text[j - 1])) spent.add(j);
      out += ch;
      i++;
      continue;
    }
    out += ch + (inner ? transform(inner) : inner) + closer;
    i = closer ? j + 1 : j;
  }
  return out;
}

/* A blank line (newline, optional non-newline whitespace, newline) at `at`. */
const PARAGRAPH_BREAK_RE = /\n[^\S\n]*\n/y;
function isParagraphBreakAt(text: string, at: number): boolean {
  if (text[at] !== '\n') return false;
  PARAGRAPH_BREAK_RE.lastIndex = at;
  return PARAGRAPH_BREAK_RE.test(text);
}

/* Scan a string for dialogue spans (text between matched quote characters)
   that are entirely uppercase, and prepend `[shouting]` inside the quote.
   The transform is idempotent — a quote already starting with any audio
   tag is left alone. Returns the rewritten string. */
export function tagShoutingDialog(text: string, extractorVersion: number): string {
  return rewriteQuoteSpans(
    text,
    (inner) => {
      if (LEADING_TAG_RE.test(inner)) return inner;
      if (!isShoutingRun(inner)) return inner;
      return '[shouting] ' + denormaliseShouting(inner);
    },
    extractorVersion,
  );
}

/* Tag quoted dialog with `[excited]` when it contains one or more `!`
   characters. Skips lines already tagged (idempotent) and skips lines
   that are shouting (precedence: shouting > excited — a full-caps shout
   wins over a generic exclamation cue). */
export function tagExcitedDialog(text: string, extractorVersion: number): string {
  return rewriteQuoteSpans(
    text,
    (inner) => {
      if (LEADING_TAG_RE.test(inner)) return inner;
      if (!inner.includes('!')) return inner;
      if (isShoutingRun(inner)) return inner;
      return '[excited] ' + inner;
    },
    extractorVersion,
  );
}

/* Tag quoted dialog with `[hesitant]` when it starts or ends with an
   ellipsis (Unicode `…` or 2+ consecutive dots). Skips lines already
   tagged. Excitement takes precedence — a line with both `!` and `…`
   stays excited, not hesitant. */
const HESITATION_LEADING_RE = /^\s*(?:…|\.{2,})/;
const HESITATION_TRAILING_RE = /(?:…|\.{2,})\s*["”»“]?\s*$/;

export function tagHesitantDialog(text: string, extractorVersion: number): string {
  return rewriteQuoteSpans(
    text,
    (inner) => {
      if (LEADING_TAG_RE.test(inner)) return inner;
      if (!HESITATION_LEADING_RE.test(inner) && !HESITATION_TRAILING_RE.test(inner)) return inner;
      return '[hesitant] ' + inner;
    },
    extractorVersion,
  );
}

/* Convert markdown-style emphasis (`*foo*`, `_foo_`) to `[emphatic] foo`.
   - Skips `**bold**` and `__bold__` runs by treating them as a single
     emphasis (still `[emphatic]`, no separate tag).
   - Ignores stray asterisks/underscores without a closing partner.
   - Leaves bracketed tags alone if already present (idempotent). */
export function tagMarkdownEmphasis(text: string): string {
  // Order matters: handle **bold** and __bold__ first so the single-char
  // pass below doesn't half-consume them.
  let out = text.replace(/\*\*([^*\n]+?)\*\*/g, (_m, body: string) =>
    body.trim() ? `[emphatic] ${body}` : _m,
  );
  out = out.replace(/__([^_\n]+?)__/g, (_m, body: string) =>
    body.trim() ? `[emphatic] ${body}` : _m,
  );
  out = out.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, (_m, lead: string, body: string) =>
    body.trim() ? `${lead}[emphatic] ${body}` : _m,
  );
  out = out.replace(/(^|[^_\w])_([^_\n]+?)_(?!_)/g, (_m, lead: string, body: string) =>
    body.trim() ? `${lead}[emphatic] ${body}` : _m,
  );
  return out;
}

/* Convert HTML emphasis tags (`<em>`, `<i>`, `<strong>`, `<b>`) to
   `[emphatic] …` inline. Run BEFORE general HTML stripping so the
   tag boundaries are still visible. `extractorVersion` is the book's
   (`version.ts`); below 3 the output is exactly the pre-#5563 one. */
export function tagHtmlEmphasis(html: string, extractorVersion: number): string {
  if (extractorVersion < 3) {
    return replaceEmphasis(html, EMPHASIS_FLAVOUR_V1, (_lead, body) =>
      body.trim() ? `[emphatic] ${body}` : body,
    );
  }
  return replaceEmphasis(html, EMPHASIS_FLAVOUR_V3, (lead: string | undefined, body: string) => {
    const head = lead ?? '';
    if (!body.trim()) return head + body;
    // No word glued to the element's opening: the tag leads the body as before.
    if (!head) return `[emphatic] ${body}`;
    // The body continues the glued word (drop cap `Q</span><em>UINCE…`,
    // `it<em>’s</em>`): the tag belongs before the rejoined word, not inside it.
    if (HTML_EMPHASIS_BODY_JOIN_RE.test(body.replace(/^(?:<[^>]*>)+/, ''))) {
      return `[emphatic] ${head}${body}`;
    }
    // Body opens on punctuation (`herself<em>, that is it</em>`): the tag goes
    // after the punctuation + its space, or nowhere if nothing but punctuation.
    const punct = EMPHASIS_LEADING_PUNCT_RE.exec(body);
    if (punct) {
      const rest = body.slice(punct[0].length);
      // A `<` after the last `>` cannot open a tag, so only the part up to it is
      // scanned: a long unterminated `<` run would otherwise cost one full scan
      // per `<` (#5662).
      const lastGt = rest.lastIndexOf('>');
      const visible =
        lastGt < 0 ? rest : rest.slice(0, lastGt + 1).replace(/<[^>]*>/g, '') + rest.slice(lastGt + 1);
      if (!/[\p{L}\p{N}]/u.test(visible)) return head + body;
      return `${head}${punct[0]}[emphatic] ${rest}`;
    }
    return `${head}[emphatic] ${body}`;
  });
}

/* An apostrophe as the source spells it: literal, or an entity (tagHtmlEmphasis
   runs before entity decoding). */
export const APOS = "(?:['\\u2019]|&(?:rsquo|apos|#0*39|#0*8217|#x0*2019);)";
const HTML_EMPHASIS_BODY_JOIN_RE = new RegExp(`^${APOS}?[\\p{L}\\p{M}\\p{N}]`, 'iu');

/* The element matcher, driven by hand (#5662). It finds exactly what this
   expression did, with the same text in each capture, but never rescans:

     ((?<![L]|[L]APOS)[L]+(?:APOS[L]+)*(?:<\/?(?:span|a|small|abbr|sup|sub|u|font|big)\b[^>]*>)*)?
       <(em|i|strong|b)\b[^>]*>([\s\S]*?)<\/\2\s*>            ([L] = [\p{L}\p{M}\p{N}])

   Group 1 = a word (letters, digits, inner apostrophes: `it’s`, `O'Brien`, `10`)
   plus inline closers such as `</span>`, butted against the element's opening;
   group 2 = the tag name, group 3 = the body. Block tags (`</p>`, `</div>`,
   `<br>`, ...) are not in the inline list, so a word never rejoins across a
   block boundary. The head may not start after a letter or after `letter +
   apostrophe` (a lookbehind, so a long `a'a'a'...` chain is scanned once from its
   first letter, not once per letter). Version < 3 is the same expression without
   group 1, without `u`, and with `\1`: no word rejoining.

   Why the expression itself was not kept: `[^>]*` ends a tag at the next `>`
   even across a `<`, so every unterminated `<i<i<i...` (or `<i>x<i>x...` with no
   closer, or a word-glued `<span ` run) re-scanned to the end of the text from
   each `<`, 1-7 s at 40k characters. Hand-driven, these facts make it linear:
   - a tag ends at the next `>`, which a sorted index of every `>` answers in
     O(log n) however many `<` share it;
   - an opener whose body has no closer after it fails, and so does every later
     opener of the same tag (its `>` is no earlier), so that tag is dead from there on;
   - a run of inline closers ends at the same place whichever of its words is
     the start, so each end is remembered (`chainMemo`). */
const WORD_CHAR = '[\\p{L}\\p{M}\\p{N}]';
const WORD_RE = `(?<!${WORD_CHAR}|${WORD_CHAR}${APOS})${WORD_CHAR}+(?:${APOS}${WORD_CHAR}+)*`;
const EMPHASIS_OPEN = '<(em|i|strong|b)\\b';
const INLINE_CLOSER_OPEN = '<\\/?(?:span|a|small|abbr|sup|sub|u|font|big)\\b';
const EMPHASIS_NAMES = ['em', 'i', 'strong', 'b'];

interface EmphasisFlavour {
  /** next start worth trying: an opener, or (v3) a word that ends at a `<` */
  candidate: RegExp;
  /** an opener exactly at lastIndex */
  opener: RegExp;
  /** an inline closer's `<name` exactly at lastIndex (v3 only) */
  inlineCloser: RegExp;
  /** per emphasis tag: the first `</tag\s*>` from lastIndex */
  closers: RegExp[];
}

function emphasisFlavour(flags: string, withHead: boolean): EmphasisFlavour {
  return {
    candidate: new RegExp(
      withHead ? `${WORD_RE}(?=<)|${EMPHASIS_OPEN}` : EMPHASIS_OPEN,
      `g${flags}`,
    ),
    opener: new RegExp(EMPHASIS_OPEN, `y${flags}`),
    inlineCloser: new RegExp(INLINE_CLOSER_OPEN, `y${flags}`),
    closers: EMPHASIS_NAMES.map((name) => new RegExp(`<\\/${name}\\s*>`, `g${flags}`)),
  };
}
const EMPHASIS_FLAVOUR_V1 = emphasisFlavour('i', false);
const EMPHASIS_FLAVOUR_V3 = emphasisFlavour('iu', true);

/* Which of EMPHASIS_NAMES a matched `(em|i|strong|b)` is (case-insensitively;
   with `u` the `s` of `strong` also matches U+017F). */
function emphasisKind(name: string): number {
  const c = name[0].toLowerCase();
  return c === 'e' ? 0 : c === 'i' ? 1 : c === 'b' ? 3 : 2;
}

function replaceEmphasis(
  html: string,
  fl: EmphasisFlavour,
  render: (lead: string | undefined, body: string) => string,
): string {
  // Sorted positions of every `>` (built on first use); nextGt(pos) = the first
  // at or after pos, or -1.
  let gts: number[] | null = null;
  const nextGt = (pos: number): number => {
    if (!gts) {
      gts = [];
      for (let i = html.indexOf('>'); i >= 0; i = html.indexOf('>', i + 1)) gts.push(i);
    }
    let lo = 0;
    let hi = gts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (gts[mid] < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo < gts.length ? gts[lo] : -1;
  };
  // chainMemo: position of a closer tag's `>` -> where the closer run after it ends.
  const chainMemo = new Map<number, number>();
  const chainEnd = (from: number): number => {
    const path: number[] = [];
    let cur = from;
    let end = -1;
    for (;;) {
      fl.inlineCloser.lastIndex = cur;
      if (!fl.inlineCloser.test(html)) {
        end = cur;
        break;
      }
      const gt = nextGt(cur);
      if (gt < 0) {
        end = cur;
        break;
      }
      const known = chainMemo.get(gt);
      if (known !== undefined) {
        end = known;
        break;
      }
      path.push(gt);
      cur = gt + 1;
    }
    for (const gt of path) chainMemo.set(gt, end);
    return end;
  };

  /* Per tag, the first opener position known to fail; it and every later opener
     fail. Marks can arrive out of position order (a word's closer run reaches ahead
     to an opener, then an earlier opener inside that run's attributes is tried);
     that stays correct because an opener at or past the mark is skipped before it
     can write, so every write only lowers the mark, and a later opener's `>` is
     never earlier than an earlier opener's. */
  const deadFrom = [Infinity, Infinity, Infinity, Infinity];
  let out = '';
  let copied = 0;
  let pos = 0;
  for (;;) {
    fl.candidate.lastIndex = pos;
    const cand = fl.candidate.exec(html);
    if (!cand) break;
    const start = cand.index;
    let openAt = start;
    let name = cand[1];
    if (name === undefined) {
      // A word butted against `<`: valid only if its closer run ends on an opener.
      openAt = chainEnd(start + cand[0].length);
      fl.opener.lastIndex = openAt;
      const opened = fl.opener.exec(html);
      if (opened) name = opened[1];
    }
    const kind = name === undefined ? -1 : emphasisKind(name);
    if (kind < 0 || openAt >= deadFrom[kind]) {
      // Step over a whole astral character: V8 moves a unicode-mode `lastIndex`
      // that points inside a surrogate pair back to the pair's start, so `+ 1`
      // would find the same candidate for ever.
      pos = start + (html.codePointAt(start)! > 0xffff ? 2 : 1);
      continue;
    }
    const gt = nextGt(openAt);
    const closer = fl.closers[kind];
    closer.lastIndex = gt + 1;
    const closed = gt < 0 ? null : closer.exec(html);
    if (!closed) {
      deadFrom[kind] = openAt;
      // (same astral step as above)
      pos = start + (html.codePointAt(start)! > 0xffff ? 2 : 1);
      continue;
    }
    const lead = openAt > start ? html.slice(start, openAt) : undefined;
    out += html.slice(copied, start) + render(lead, html.slice(gt + 1, closed.index));
    copied = pos = closed.index + closed[0].length;
  }
  return copied === 0 ? html : out + html.slice(copied);
}

const EMPHASIS_LEADING_PUNCT_RE =
  /^(?:<[^>]*>|\s)*[.,?!;:\u201d\u2019\u00bb\u300d\u300f\u2026)\]]+(?:<[^>]*>|\s)*/;
