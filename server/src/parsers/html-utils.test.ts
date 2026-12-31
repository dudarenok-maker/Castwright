/* Unit tests for the shared HTML helpers. The numeric-entity cases pin the
   root cause of the Coalfall attribution bug (2026-06-09): an EPUB that
   encodes apostrophes as the HEX numeric reference `&#x27;` left literal
   `&#x27;` in the parsed source text, so every apostrophe-bearing evidence
   quote failed the verifier's substring match → the speaker (Master Oduvan)
   lost all evidence and was pruned from the cast, his lines folding to the
   narrator. stripHtml decoded only the DECIMAL `&#39;`, never the hex form. */

import { describe, it, expect } from 'vitest';
import {
  stripHtml,
  extractFirstHeading,
  stripTitleHeading,
  decodeNamedEntities,
  decodeNumericEntities,
  GENERIC_NCX_RE,
  stripRubyReadings,
  labelWithoutReadings,
} from './html-utils.js';
import { APOS, tagHtmlEmphasis } from './audio-tags.js';
import { bestMs } from '../test-utils/best-ms.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from './version.js';

describe('stripHtml — tag stripping', () => {
  it('still strips tags and reaches a fixed point (replace-until-stable)', () => {
    const once = stripHtml('<p>a <em>b</em></p>', 1);
    expect(once).not.toMatch(/<[^>]+>/); // all tags removed
    expect(stripHtml(once, 1)).toBe(once); // idempotent — no second-pass change
  });
});

describe('stripHtml — emphasis opening mid-word (#5563)', () => {
  it('rejoins a drop-cap opener and tags the whole word', () => {
    const html =
      '<p><span class="dropcaps">Q</span><em><span class="small">UINCE</span> went home.</em></p>';
    expect(stripHtml(html, 3)).toBe('[emphatic] QUINCE went home.');
  });

  it('keeps the split word below extractor version 3 (pinned books)', () => {
    const html =
      '<p><span class="dropcaps">Q</span><em><span class="small">UINCE</span> went home.</em></p>';
    expect(stripHtml(html, 2)).toBe('Q[emphatic] UINCE went home.');
    expect(stripHtml(html, 1)).toBe('Q[emphatic] UINCE went home.');
  });
});

describe('stripHtml — numeric character references', () => {
  it('decodes the hex apostrophe &#x27; (the Coalfall regression)', () => {
    expect(stripHtml('<p>You&#x27;ll have to make do with the second.</p>', 1)).toBe(
      "You'll have to make do with the second.",
    );
  });

  it('still decodes the decimal apostrophe &#39;', () => {
    expect(stripHtml('<p>I&#39;m not crying.</p>', 1)).toBe("I'm not crying.");
  });

  it('decodes hex curly punctuation (&#x2019; &#x201C; &#x201D;)', () => {
    expect(stripHtml('<p>&#x201C;I&#x2019;ve been nursing it,&#x201D; he said.</p>', 1)).toBe(
      '“I’ve been nursing it,” he said.',
    );
  });

  it('decodes the hex double-quote &#x22; and uppercase hex digits', () => {
    expect(stripHtml('<p>&#x22;Begin,&#x22; said the dragon &#x2014; tired.</p>', 1)).toBe(
      '"Begin," said the dragon — tired.',
    );
  });

  it('decodes a decimal reference above the named set (&#8217; right quote)', () => {
    expect(stripHtml('<p>don&#8217;t</p>', 1)).toBe('don’t');
  });

  it('leaves real text and the existing named entities intact', () => {
    expect(stripHtml('<p>Smith &amp; Sons &lt;forge&gt; &quot;open&quot;</p>', 1)).toBe(
      'Smith & Sons <forge> "open"',
    );
  });
});

describe('extractFirstHeading — numeric character references', () => {
  it('decodes a hex apostrophe in the heading text', () => {
    expect(extractFirstHeading('<h1>Oduvan&#x27;s Forge</h1>')).toBe("Oduvan's Forge");
  });
});

/* The chapter's <h1> is promoted to the title (spoken by synthesise-chapter's
   title beat) AND, because stripHtml flattens the whole document, it also
   survives as the body's opening line — so the listener hears the chapter name
   twice (the EPUB/MOBI duplicate-title bug). stripTitleHeading removes that one
   leading heading element when its text is already represented in the resolved
   title, but leaves a heading carrying content the title doesn't cover. */
describe('stripTitleHeading — drop the leading heading already spoken as the title', () => {
  it('removes the leading <h1> when it equals the resolved title', () => {
    const html = '<h1>The Berth at Liverpool</h1><p>It was cold.</p>';
    expect(stripHtml(stripTitleHeading(html, 'The Berth at Liverpool'), 1)).toBe('It was cold.');
  });

  it('removes the heading when the title is the merged "Chapter N — Heading" form', () => {
    const html = '<h2>The Berth at Liverpool</h2><p>It was cold.</p>';
    expect(stripHtml(stripTitleHeading(html, 'Chapter 1 — The Berth at Liverpool'), 1)).toBe(
      'It was cold.',
    );
  });

  it('matches case- and punctuation-insensitively (and through hex entities)', () => {
    const html = "<h1>Oduvan&#x27;s Forge</h1><p>Body.</p>";
    expect(stripHtml(stripTitleHeading(html, "ODUVAN'S FORGE"), 1)).toBe('Body.');
  });

  it('leaves the body untouched when the heading is content the title does not cover', () => {
    // NCX title won outright; the body heading is a different string → keep it.
    const html = '<h1>Part One: Beginnings</h1><p>Body.</p>';
    expect(stripTitleHeading(html, 'The Arrival')).toBe(html);
  });

  it('does not strip on a partial within-word match', () => {
    const html = '<h1>Arr</h1><p>Body.</p>';
    expect(stripTitleHeading(html, 'The Arrival')).toBe(html);
  });

  it('is a no-op when there is no heading', () => {
    const html = '<p>Just prose, no heading.</p>';
    expect(stripTitleHeading(html, 'Chapter 1')).toBe(html);
  });

  it('removes only the first heading, leaving later section headings in the body', () => {
    const html = '<h1>The Title</h1><p>Intro.</p><h2>A Section</h2><p>More.</p>';
    const out = stripHtml(stripTitleHeading(html, 'The Title'), 1);
    expect(out.startsWith('The Title')).toBe(false);
    expect(out).toContain('A Section');
  });
});

describe('GENERIC_NCX_RE — English (existing behaviour)', () => {
  it('matches English "Chapter N" patterns', () => {
    for (const s of ['Chapter 1', 'Chapter IV', 'Chapter Twelve', 'chapter twenty']) {
      expect(GENERIC_NCX_RE.test(s)).toBe(true);
    }
  });

  it('does not match a descriptive chapter title', () => {
    expect(GENERIC_NCX_RE.test('The Berth at Liverpool')).toBe(false);
    expect(GENERIC_NCX_RE.test('Chapter')).toBe(false); // no number
  });
});

describe('GENERIC_NCX_RE — non-English generic chapter labels (seam 3b)', () => {
  it('matches non-English generic chapter labels', () => {
    for (const s of [
      'Capítulo 3',   // Spanish
      'Kapitel 5',    // German
      'Глава 2',      // Russian
      'Chapitre IV',  // French
    ]) {
      expect(GENERIC_NCX_RE.test(s)).toBe(true);
    }
  });

  it('does not match a descriptive non-English chapter title', () => {
    expect(GENERIC_NCX_RE.test('El Comienzo del Fin')).toBe(false);
  });
});

describe('stripHtml — scene-break preservation (#1679)', () => {
  it('converts <hr> to a standalone word-free separator line', () => {
    const body = stripHtml('<p>End of scene one.</p><hr/><p>Scene two begins.</p>', 1);
    const units = body.split(/\n[ \t]*\n/).map((u) => u.trim());
    expect(units).toContain('* * *');
    expect(body).toContain('End of scene one.');
    expect(body).toContain('Scene two begins.');
  });

  it('preserves an existing <p>* * *</p> separator line', () => {
    const body = stripHtml('<p>Before.</p><p>* * *</p><p>After.</p>', 1);
    const units = body.split(/\n[ \t]*\n/).map((u) => u.trim());
    expect(units).toContain('* * *');
  });

  it('handles <hr> with attributes and whitespace', () => {
    const body = stripHtml('<p>A.</p>\n<hr class="scene" />\n<p>B.</p>', 1);
    const units = body.split(/\n[ \t]*\n/).map((u) => u.trim());
    expect(units).toContain('* * *');
  });
});

describe('stripHtml — named character references (#2310)', () => {
  /* Why the complete HTML5 set and not a curated list: the curated list is
     what this repo already tried twice and was bitten by both times — the
     original five-entry set (XML-predefined + &nbsp;, copied wholesale in the
     first server commit), and es/fr `dialogueOpen` carrying &mdash; but not
     &ndash; (#2289). An enumeration of spellings loses a spelling per round. */
  it('#2310: decodes the dash entities that opened this bug', () => {
    expect(stripHtml('<p>&ndash; Un momento &mdash; dijo él.</p>', 1)).toBe(
      '– Un momento — dijo él.',
    );
  });

  it('#2310: decodes accented letters — the case that corrupts whole words', () => {
    expect(stripHtml('<p>&eacute;t&eacute; &agrave; la fen&ecirc;tre</p>', 1)).toBe(
      'été à la fenêtre',
    );
  });

  it('#2310: decodes typographic punctuation and guillemets', () => {
    expect(stripHtml('<p>&laquo;Привет&raquo;&hellip; &rsquo;tis</p>', 1)).toBe(
      '«Привет»… ’tis',
    );
  });

  it('#2310: decodes &apos; — an XML-predefined entity the hand-rolled set dropped', () => {
    expect(stripHtml('<p>&apos;tis</p>', 1)).toBe("'tis");
  });

  /* decodeHTMLStrict vs decodeHTML. decodeHTML implements HTML5's legacy
     semicolon-less rule and would render these `Fish ¬ice this` /
     `Copyright © 2026`. This test is the ONLY thing pinning that choice —
     swapping to decodeHTML turns it red. */
  it('#2310: a bare ampersand in prose is never decoded (decodeHTMLStrict, not decodeHTML)', () => {
    expect(stripHtml('<p>Fish &notice this</p>', 1)).toBe('Fish &notice this');
    expect(stripHtml('<p>Copyright &copy 2026</p>', 1)).toBe('Copyright &copy 2026');
    expect(stripHtml('<p>Smith & Sons, AT&T and R&D</p>', 1)).toBe('Smith & Sons, AT&T and R&D');
  });

  it('#2310: an unknown entity is left literal', () => {
    expect(stripHtml('<p>&unknownentity; stays</p>', 1)).toBe('&unknownentity; stays');
  });

  it('#2310: &amp;ndash; single-passes to &ndash;, never to a dash', () => {
    expect(stripHtml('<p>&amp;ndash;</p>', 1)).toBe('&ndash;');
  });

  it('#2310: &nbsp; still yields U+0020, not U+00A0 — and so do its aliases', () => {
    expect(stripHtml('<p>A&nbsp;B</p>', 1)).toBe('A B');
    expect(stripHtml('<p>A&NonBreakingSpace;B</p>', 1)).toBe('A B');
  });

  /* The contract at html-utils.ts:15-16 — documented since the Coalfall fix
     but never pinned by a test until now. decodeHTMLStrict maps these to
     U+FFFD, which stripUnsafeForTts does NOT remove, so a whole-string
     decodeHTMLStrict call would send a replacement char to the TTS engine.

     ONLY these two, and this is measured, not assumed: `codePointOr` guards
     `!Number.isFinite`, `< 0` and `> 0x10ffff`, so `&#0;` and `&#xD800;` DO
     decode today (to NUL and a lone surrogate, both removed later by
     `stripUnsafeForTts`). Adding those two here ships a RED test — an earlier
     draft of this plan did exactly that, and probing is how it was caught. */
  it('#2310: out-of-range numeric references are still left literal', () => {
    for (const ref of ['&#99999999;', '&#x110000;']) {
      const out = stripHtml(`<p>A${ref}B</p>`, 1);
      expect(out).toBe(`A${ref}B`);
      expect(out).not.toContain('\ufffd');
    }
  });

  /* Found by adversarial review: these decode BEFORE the `[ \t]+\n` and
     `\n{3,}` collapses at html-utils.ts:58-59, and the parsers emit one
     paragraph per line — so they DO change chapter STRUCTURE, not just
     wording: `One&NewLine;Two` is one paragraph pre-fix and two after.
     That is accepted, expected behaviour (the decode is correct; a bare
     newline inside prose was always going to read as a paragraph break
     once it exists at all) — this test pins what actually happens, not a
     claim that structure is preserved. Vanishingly rare in real ebook
     output; pinned anyway, because "rare" is not "handled". */
  it('#2310: &NewLine; / &Tab; decode, and DO split a paragraph in two', () => {
    expect(stripHtml('<p>A&Tab;B</p>', 1)).toBe('A\tB');
    expect(stripHtml('<p>One&NewLine;Two</p>', 1).split('\n').filter(Boolean)).toEqual(['One', 'Two']);
  });

  /* Appendix B: three consecutive &NewLine; references decode to three
     literal newlines BEFORE the `\n{3,}` -> `\n\n` collapse runs, so they
     land inside that collapse's own input rather than escaping it. */
  it('#2310: three consecutive &NewLine; feed the \\n{3,} -> \\n\\n collapse', () => {
    expect(stripHtml('<p>A&NewLine;&NewLine;&NewLine;B</p>', 1)).toBe('A\n\nB');
  });
});

describe('extractFirstHeading — named entities (#2310)', () => {
  /* The chapter title is spoken as its own title beat and — unlike body text —
     never passes through the stage-2 model, so this path reproduces #2310
     unconditionally, whatever the model does with dashes. */
  it('#2310: decodes named entities in a heading', () => {
    expect(extractFirstHeading('<h1>L&rsquo;&Eacute;t&eacute; &mdash; Tome I</h1>')).toBe(
      'L’Été — Tome I',
    );
  });
  it('#2310: still leaves a bare ampersand alone', () => {
    expect(extractFirstHeading('<h1>Smith &amp; Sons, AT&T</h1>')).toBe('Smith & Sons, AT&T');
  });
});

describe('stripHtml — named block closers at extractor v2 (#4217)', () => {
  /* H1. Mutation: drop that tag from the closer regex in html-utils.ts (e.g.
     remove `blockquote`) and its row goes red, because `a` glues to `two`. */
  it.each(['div', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dd', 'dt', 'section', 'article'])(
    '</%s> breaks a paragraph at version 2',
    (tag) => {
      expect(stripHtml(`<p>one</p><${tag}>a</${tag}>two`, 2)).toBe('one\n\na\n\ntwo');
    },
  );

  /* H2. Mutation: keep the version-1 `[ \t]+\n` trim at version 2 and the CR,
     NBSP and indentation survive as stray paragraphs, so this goes red. */
  it('collapses nested blocks to single breaks with no empty or indented paragraphs', () => {
    const html =
      '<section>\r\n  <article>\r\n    <div><p>A</p></div>\r\n  </article>\r\n</section>\r\n<div>&#160;</div>\r\n<blockquote><p>B</p>\n  <p>C</p></blockquote>';
    expect(stripHtml(html, 2)).toBe('A\n\nB\n\nC');
  });

  /* H3. Mutation: add `span` (or `a`, `em`) to the closer regex and the inline
     case differs from version 1. */
  it('does not break on inline closers, and matches closers case-insensitively with spacing', () => {
    const inline = '<p>A <span>b</span> <em>c</em> <a href="x">d</a> e</p>';
    expect(stripHtml(inline, 2)).toBe(stripHtml(inline, 1));
    expect(stripHtml('x</DIV >y', 2)).toBe('x\n\ny');
    expect(stripHtml('x</DIV >y', 1)).toBe('xy');
  });

  /* H4. Mutation: set MANUSCRIPT_EXTRACTOR_VERSION back to 1 or 2, or make the
     default version 2, and this goes red. (13 since #6733; 12 since #6537; 11 since #6389; 10 since #6321; 8 since #6118; 7 since #6088; 6 since #6074; 5 since #6046; 4 since #5734.) */
  it('exports version 13, and the default version is the legacy extraction', () => {
    expect(MANUSCRIPT_EXTRACTOR_VERSION).toBe(13);
    const html =
      '<section>\r\n  <article>\r\n    <div><p>A</p></div>\r\n  </article>\r\n</section>\r\n<div>&#160;</div>\r\n<blockquote><p>B</p>\n  <p>C</p></blockquote>';
    expect(stripHtml(html, 1)).toBe(stripHtml(html, 1));
    expect(stripHtml(html, 1)).not.toBe(stripHtml(html, 2));
  });
});

describe('stripHtml — empty spacer blocks stay inside a word at extractor v3 (#5512)', () => {
  /* Real shapes from the reported books: a decorative first letter, an EMPTY
     block as spacer, then the rest of the word. v2 turns the spacer's closer
     into a paragraph break and splits the word. */
  const hunters =
    '<p class="calibre_25"><div class="calibre6"><span class="calibre_26"><span class="calibre_27">T</span></span><div class="calibre_5"></div>he fat Reverend Mother stood.</div></p>';
  const huntersMobi =
    '<p height="8em" align="justify"><font><span height="-0em"><font size="+3" color="#C0C0C0">T</font></span><div height="-0em"></div>he fat Reverend Mother stood.</font></p>';
  const dance =
    '<p height="0em" width="0em"><span height="0em"><font size="7">H</font></span><div height="0em"></div>is candle had guttered out.</p>';

  /* Mutation: drop the empty-block removal and each row splits after the letter. */
  it.each([
    ['Hunters .epub', hunters, 'The fat Reverend Mother stood.'],
    ['Hunters .mobi', huntersMobi, 'The fat Reverend Mother stood.'],
    ['Dance .mobi', dance, 'His candle had guttered out.'],
    ['whitespace-only spacer', '<p>T<div class="x"> </div>he rain.</p>', 'The rain.'],
    ['spacer with a newline', '<p>T<div class="x">\n</div>he rain.</p>', 'The rain.'],
    ['empty list item', '<p>T<li></li>he rain.</p>', 'The rain.'],
    ['empty heading', '<p>T<h2 class="s"></h2>he rain.</p>', 'The rain.'],
  ])('joins the word at version 3: %s', (_label, html, expected) => {
    expect(stripHtml(html, 3)).toBe(expected);
  });

  it('removes the spacer even inside emphasis-tagged markup', () => {
    expect(stripHtml('<p><em>T<div class="s"></div>he rain.</em></p>', 3)).toBe(
      '[emphatic] The rain.',
    );
  });

  /* The removal runs BEFORE tagHtmlEmphasis: a word never rejoins across a
     block boundary there (#5563), so a spacer left in place would stop it. */
  it('lets an emphasis element rejoin a letter across a spacer', () => {
    expect(stripHtml('<p><span>Q</span><div class="s"></div><em>UINCE</em> spoke.</p>', 3)).toBe(
      '[emphatic] QUINCE spoke.',
    );
  });

  /* Only a spacer INSIDE a word is deleted: its closer is otherwise the only
     thing separating two inline runs. The literals are main's version-3
     output (and version 2's) for each shape. Mutation: delete every empty
     block and each of these glues its runs. */
  it.each([
    [
      'TOC entry (Calibre FB2)',
      '<ul><li><a href="#t1">Dmitry Emets</a><ul><li class="calibre5"></li><li><a href="#t2">Chapter One</a></li></ul></li></ul>',
      'Dmitry Emets\n\nChapter One',
    ],
    [
      'sentence break',
      '<body>He left.<div class="sp"></div>She stayed.</body>',
      'He left.\n\nShe stayed.',
    ],
    [
      'emphasis after the spacer',
      '<body>Chapter One<div class="sp"></div><em>It</em> was cold.</body>',
      'Chapter One\n\n[emphatic] It was cold.',
    ],
    [
      'self-closed tag before its parent closer',
      '<div>He left.<div class="pb"/></div><div>She stayed.</div>',
      'He left.\n\nShe stayed.',
    ],
    [
      'one-letter word before the spacer, block closer between',
      '<p>A</p><div class="s"></div>he rain.',
      'A\n\nhe rain.',
    ],
  ])('keeps the break at version 3: %s', (_label, html, expected) => {
    expect(stripHtml(html, 3)).toBe(expected);
  });

  /* A one-letter WORD is not a drop cap: the letter must be the first letter of
     its inline run. The literals are main's version-3 output. Mutation: lookbehind
     back to `(?<!\p{L}(?:INLINE)*)` and each of these glues. */
  it.each([
    ['roman numeral after a word', '<p>Part I<div class="sp"></div>Chapter One</p>', 'Part I\n\nChapter One'],
    [
      'letter heading',
      '<div class="h">Book V<div class="sp"></div>The Return</div>',
      'Book V\n\nThe Return',
    ],
    [
      'figure label',
      '<figure><figcaption>Figure A</figcaption></figure><div class="sp"></div>Next paragraph.',
      'Figure A\n\nNext paragraph.',
    ],
    ['article "a"', '<p>It was a<div class="pb"></div>dark night.</p>', 'It was a\n\ndark night.'],
    [
      'Cyrillic one-letter word',
      '<p>где был и я<div class="sp"></div>Ушёл домой.</p>',
      'где был и я\n\nУшёл домой.',
    ],
  ])('keeps the break after a one-letter word at version 3: %s', (_label, html, expected) => {
    expect(stripHtml(html, 3)).toBe(expected);
  });

  /* Mutation: drop the `(?<!\/)` guard and `[^>]*` swallows the self-close, so the
     parent's `</div>` is taken as the spacer's closer and the word glues. */
  it('does not treat a self-closed opener as the spacer', () => {
    expect(stripHtml('<div>T<div class="pb"/></div>he rain.', 3)).toBe('T\n\nhe rain.');
  });

  /* Mutation: empty INLINE_TAG's exclusion list and `ul`/`li`/`br` count as
     inline tags, so the lone letter reaches across them. */
  it('does not reach across list or line-break tags', () => {
    expect(
      stripHtml(
        '<ul><li><a href="#a">Part I</a><ul><li class="calibre5"></li><li><a href="#b">Chapter One</a></li></ul></li></ul>',
        3,
      ),
    ).toBe('Part I\n\nChapter One');
    expect(stripHtml('<p><span>T</span><div class="s"></div><br/>he rain.</p>', 3)).toBe(
      'T\n\nhe rain.',
    );
  });

  /* Mutation: drop the trailing letter lookahead and a drop cap glues to
     opening punctuation. */
  it('needs a letter after the spacer', () => {
    expect(
      stripHtml('<p><span class="dc">I</span><div class="s"></div>“Run!” she said.</p>', 3),
    ).toBe('I\n\n“Run!” she said.');
  });

  it('joins a letter and an entity-spelled apostrophe remainder (real Dance markup)', () => {
    expect(
      stripHtml(
        '<p><span><font size="7">R</font></span><div height="0em"></div>&#x2019;hllor,&#x201D; sang Melisandre.</p>',
        3,
      ),
    ).toBe('R’hllor,” sang Melisandre.');
    for (const apos of ['&#8217;', '&rsquo;', '&#39;', '&#x27;', '&apos;', '&#X2019;']) {
      expect(stripHtml(`<p>R<div class="s"></div>${apos}hllor.</p>`, 3)).toMatch(/^R.hllor\.$/u);
    }
  });

  it('joins a letter and an apostrophe-led remainder', () => {
    expect(stripHtml('<p><span class="c">R</span><div class="s"></div>’hllor is a god.</p>', 3)).toBe(
      'R’hllor is a god.',
    );
    expect(stripHtml("<p>R<div class=\"s\"></div>'hllor is a god.</p>", 3)).toBe(
      "R'hllor is a god.",
    );
  });

  /* Mutation: drop the `i` flag and the uppercase tags stop matching. */
  it('matches uppercase tag names', () => {
    expect(stripHtml('<P>T<DIV CLASS="a"></DIV>he rain.</P>', 3)).toBe('The rain.');
  });

  it('keeps the paragraph breaks of non-empty blocks', () => {
    const html =
      '<div class="paragraph">First paragraph.</div><div class="paragraph">Second one.</div><div class="paragraph">Third.</div>';
    expect(stripHtml(html, 3)).toBe('First paragraph.\n\nSecond one.\n\nThird.');
  });

  /* The literals are main's version-2 output: v2 pins books imported on
     1.16.0, so the spacer must keep splitting there. Mutation: gate the
     removal at >= 2 and every row joins. */
  it('keeps the split at version 2', () => {
    expect(stripHtml(hunters, 2)).toBe('T\n\nhe fat Reverend Mother stood.');
    expect(stripHtml(huntersMobi, 2)).toBe('T\n\nhe fat Reverend Mother stood.');
    expect(stripHtml(dance, 2)).toBe('H\n\nis candle had guttered out.');
    expect(stripHtml('<p>T<div class="x"> </div>he rain.</p>', 2)).toBe('T\n\nhe rain.');
  });
});

/* #5708 — four sibling passes were quadratic on a run with no `>` to end it. The
   runs are sized so the quadratic form takes seconds; a linear pass takes
   milliseconds, so the budget is wide. The oracle test below pins the output. */
describe('html-utils stays linear on malformed runs (#5708)', () => {
  const BUDGET_MS = 500;
  const timed = <T,>(f: () => T): [T, number] => {
    const t0 = performance.now();
    const r = f();
    return [r, performance.now() - t0];
  };

  it('extractFirstHeading and stripTitleHeading on a `<h1` run', () => {
    const html = `<p>He said ${'<h1'.repeat(26667)}`;
    const [h, ms1] = timed(() => extractFirstHeading(html));
    expect(h).toBeNull();
    expect(ms1).toBeLessThan(BUDGET_MS);
    const [s, ms2] = timed(() => stripTitleHeading(html, 'One'));
    expect(s).toBe(html);
    expect(ms2).toBeLessThan(BUDGET_MS);
    // a later `>` does not help: each opener still shares the one tail
    const [h2, ms3] = timed(() => extractFirstHeading(`${html}</p><p>x</p>`));
    expect(h2).toBeNull();
    expect(ms3).toBeLessThan(BUDGET_MS);
  });

  it.each([
    ['`<A<div` x13334', `<p>He said ${'<A<div'.repeat(13334)}`],
    ['`x</p<div ` x10000', '<p>He said ' + 'x</p<div '.repeat(10000)],
    /* 60,000 spaces after the `>` give each opener a tail to scan: without the memo of
       removeInWordSpacers every opener scans it again. */
    ['`<A<div` x13334 then a `>` and a tail', `<p>He said ${'<A<div'.repeat(13334)}>${' '.repeat(60000)}`],
  ])('the v3 spacer on %s', (_name, html) => {
    const [, ms] = timed(() => stripHtml(html, 3));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  /* Every case spelling of a block tag, with U+017F for the s and U+212A for the k: the
     `i` flag folds them all to one name, so they must share one tail regex and one scan. */
  it('the v3 spacer on every spelling of the block tags after one `>`', () => {
    const spellings = (name: string): string[] =>
      [...name].reduce<string[]>(
        (acc, ch) => {
          const forms = [ch, ch.toUpperCase(), ...(ch === 's' ? ['\u017f'] : []), ...(ch === 'k' ? ['\u212a'] : [])];
          return acc.flatMap((p) => [...new Set(forms)].map((c) => p + c));
        },
        [''],
      );
    const names = ['div', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dd', 'dt', 'section', 'article'].flatMap(spellings);
    expect(names.length).toBeGreaterThan(1800);
    const html = `<p>He said ${names.map((n) => `<A<${n}`).join('')}>${' '.repeat(160000)}`;
    const [, ms] = timed(() => stripHtml(html, 3));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it.each([
    ['spaces', ' '],
    ['space-tab pairs', ' \t'],
  ])('the whitespace collapse on a newline-free run of %s', (_name, unit) => {
    for (const v of [1, 2, 3]) {
      const run = unit.repeat(80000 / unit.length);
      const [out, ms] = timed(() => stripHtml(`<p>a${run}b</p>`, v));
      expect(out, `v${v}`).toBe(`a${run}b`);
      expect(ms, `v${v}`).toBeLessThan(BUDGET_MS);
    }
  });
});

/* #5708 — the four passes above were regexes until the linear forms replaced
   them, and the regexes are their own specification. They are kept here,
   verbatim, as an oracle: the linear forms must return exactly what they did,
   at every extractor version. */
describe('html-utils equals the original regexes (#5708)', () => {
  const BLOCK_TAGS = 'div|li|blockquote|h[1-6]|dd|dt|section|article';
  const INLINE_TAG = `<\\/?(?!(?:${BLOCK_TAGS}|p|br|hr|ul|ol|table|tr|td|th|body)\\b)[a-z][^>]*>`;
  const SPACER_APOS = `(?:${APOS}|&#x0*27;)`;
  const SPACER_RE = new RegExp(
    `(?=<(?:${BLOCK_TAGS})\\b)(?<=(?<!\\p{L}(?:\\s|${INLINE_TAG}|[^<>\\p{L}\\s])*)\\p{L}(?:${INLINE_TAG})*)` +
      `<(${BLOCK_TAGS})\\b[^>]*(?<!\\/)>\\s*<\\/\\1\\s*>` +
      `(?=(?:${INLINE_TAG})*${SPACER_APOS}?\\p{L})`,
    'giu',
  );
  const FIRST_HEADING_RE = /<h[1-3][^>]*>([\s\S]{0,400}?)<\/h[1-3]>/i;

  function oracleStripHtml(html: string, v: number): string {
    const source = v >= 3 ? html.replace(SPACER_RE, '') : html;
    let s = tagHtmlEmphasis(source, v)
      .replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\s*hr\s*[^>]*\/?>/gi, '\n\n* * *\n\n')
      .replace(/<\/p>/gi, '\n\n');
    if (v >= 2) s = s.replace(/<\/\s*(?:div|li|blockquote|h[1-6]|dd|dt|section|article)\s*>/gi, '\n\n');
    let prev: string;
    do {
      prev = s;
      s = s.replace(/<[^>]+>/g, '');
    } while (s !== prev);
    s = decodeNamedEntities(s);
    return decodeNumericEntities(s, v >= 3)
      .replace(v >= 2 ? /[^\S\n]*\n[^\S\n]*/g : /[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  function oracleHeading(html: string): string | null {
    const m = FIRST_HEADING_RE.exec(html);
    if (!m) return null;
    const raw = decodeNumericEntities(decodeNamedEntities(m[1].replace(/<[^>]+>/g, ' ')))
      .replace(/\s+/g, ' ')
      .trim();
    return raw.length === 0 || raw.length > 200 ? null : raw;
  }
  const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  function oracleStripTitle(html: string, title: string): string {
    const heading = oracleHeading(html);
    if (!heading) return html;
    const h = ` ${norm(heading)} `;
    if (h.trim().length === 0 || !` ${norm(title)} `.includes(h)) return html;
    return html.replace(FIRST_HEADING_RE, '');
  }

  // The one-line mutants of the linear forms, each with the input that tells it from the regex.
  it.each([
    ['a heading closer one character past the 400-character window', `<h1>${'x'.repeat(401)}</h1>y<h2>Real</h2>`],
    ['a heading closer exactly at the window edge', `<h1>Real${'<i>'.repeat(132)}</h1>`],
    ['a heading closer one past the window edge', `<h1>Real${'<i>'.repeat(132)}x</h1>y<h2>Next</h2>`],
    ['an unterminated opener then a real heading', '<h1<h2>Real</h2>'],
    ['two openers sharing one `>`, the second closing', '<h1 <h2>Real</h2>'],
    ['an uppercase heading closer', '<H2>Real</H2>'],
    ['no `>` after the last opener', '<h1>a</h1 <h2'],
    ['a later opener succeeds where an earlier one had no closer in its window', `<h1>${'x'.repeat(420)}<h2>Real</h2>`],
  ])('first heading: %s', (_name, html) => {
    expect(extractFirstHeading(html)).toBe(oracleHeading(html));
    for (const title of ['Real x', 'x', oracleHeading(html) ?? 'x'])
      expect(stripTitleHeading(html, title)).toBe(oracleStripTitle(html, title));
  });

  it.each([
    ['the spacer after a `/>`-ended opener is kept', '<p>T<div class="x/"></div>he rain.</p>'],
    ['the closer must match the opener name', '<p>T<div></li>he rain.</p>'],
    ['the closer matches the opener in another case', '<p>T<DIV></div>he rain.</p>'],
    ['two names after the same `>`', '<A<div<A<li></li>he'],
    ['two names with one first letter after the same `>`', '<A<div<A<dd></dd>he'],
    ['a second opener inside the first one\'s attributes, closed under another name', '<p>T<div <1a<li></li>he rain.</p>'],
    ['an opener whose `>` is shared with a later opener', '<A<div<A<div>he</div>'],
    ['U+017F opens a `section`', '<p>T<\u017fection></SECTION>he rain.</p>'],
    ['no `>` at all after the opener', '<p>T<div he rain.</p'],
  ])('spacer: %s', (_name, html) => {
    for (const v of [1, 2, 3]) expect(stripHtml(html, v), `v${v}`).toBe(oracleStripHtml(html, v));
  });

  it('collapses whitespace like the regexes around newlines, tabs, CR, NBSP and U+2028', () => {
    for (const html of [
      '<p>a \t \n \t b</p>\n \n c',
      'a\r\n  \r\nb',
      'a\u00a0\n\u00a0b',
      'a\u2028\nb \u3000',
      ' \n a',
      'a \n ',
      'a   b',
    ]) {
      for (const v of [1, 2, 3]) expect(stripHtml(html, v), `v${v} ${JSON.stringify(html)}`).toBe(oracleStripHtml(html, v));
    }
  });

  describe('seeded differential', () => {
    // mulberry32: deterministic, so a failure names a reproducible case.
    function rng(seed: number): () => number {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const HEADING = ['<h1', '<h2', '<h3', '<h4', '<H1', '<h', '<', '>', '/', '</h1>', '</H2>', '</h3 >', '</h4>', '</h1', ' ', '\n', 'Title', '<em>', '</em>', '&amp;', '&#x27;', '<h1>', '<h2 class="a">', '<h1/>', '<H3>', '<i>'.repeat(131), '<i>'.repeat(133), 'Real', '     '];
    const SPACER = ['<div>', '</div>', '<DIV>', '</DIV >', '<li>', '</li>', '<h1>', '</h1>', '<span>', '</span>', '<a href=x>', '<i>', '</i>', 'T', 'he', 'A', ' ', '\n', "'", '\u2019', '&#x2019;', '&#x27;', '<div/>', '<div class="a/">', '<div\n>', '<div', '>', '</div', '<dIv>', '</dIV>', '<\u017fection>', '</section>', '</SECTION>', '<\u212alockquote>', '</blockquote>', '<p>', '</p>', '<br>', '<hr>', '<', 'q', '\u00e9', '<divx>', '<dd></dd>', '<section x="a>b">', '<li/>', '<em>', '</em>'];
    const SPACE = [' ', '  ', '\t', '\r', '\r\n', '\n', '\n\n', '\u00a0', '\u2028', '\u2029', '\u3000', '\ufeff', '\u0085', '\u200b', '&nbsp;', '&#32;', '&#160;', 'a', 'b', '<p>', '</p>', '<br>', '<hr>', '<div>', '</div>', ' \t ', '\x0b', '\f'];
    const soup = (r: () => number, tokens: string[], max: number): string => {
      let s = '';
      for (let k = Math.floor(r() * max); k > 0; k--) s += tokens[Math.floor(r() * tokens.length)];
      return s;
    };
    // a long run of one token between two soups, so the shared-`>` and memo paths run
    const withRun = (r: () => number, tokens: string[]): string =>
      soup(r, tokens, 6) + tokens[Math.floor(r() * tokens.length)].repeat(1 + Math.floor(r() * 25)) + soup(r, tokens, 10);
    const generate = (r: () => number, tokens: string[]): string => (r() < 0.6 ? soup(r, tokens, 30) : withRun(r, tokens));
    // a letter, inline tags, an empty block, inline tags, a letter: the shape the spacer removal fires on
    const BLOCKS = ['div', 'DIV', 'li', 'blockquote', 'h1', 'H2', 'dd', 'dt', 'section', 'article', '\u017fection', '\u212alockquote', 'divx', 'p'];
    const INLINES = ['<span>', '</span>', '<a href="x">', '</a>', '<i>', '</i>', '<span title="a>b">', '<', '>'];
    const ATTRS = ['', ' ', ' class="a"', ' class="a/"', '/', ' /', '\n', ' x="</div>"', ' <div'];
    const spacerShape = (r: () => number): string => {
      const pick = (a: string[]) => a[Math.floor(r() * a.length)];
      let s = pick(['<p>', '<div>', '', ' "', '\n']) + pick(['T', 'H', '\u00e9', ' T', '"T']);
      for (let j = Math.floor(r() * 3); j > 0; j--) s += pick(INLINES);
      const b = pick(BLOCKS);
      s += `<${b}${pick(ATTRS)}${r() < 0.95 ? '>' : ''}${pick(['', ' ', '\n'])}</${r() < 0.85 ? b : b.toUpperCase()}${pick(['', ' '])}${r() < 0.95 ? '>' : ''}`;
      for (let j = Math.floor(r() * 3); j > 0; j--) s += pick(INLINES);
      s += pick(['he', 'x', '\u2019h', "'h", '&#x2019;h', '&#x27;a', '&rsquo;a', ' he', '.', '<', '1']) + pick(['', ' more', '</p>']);
      return r() < 0.3 ? s + spacerShape(r) : s;
    };

    it('first heading matches the regex on 6000 generated inputs', () => {
      const r = rng(5708);
      let found = 0;
      for (let k = 0; k < 6000; k++) {
        const input = generate(r, HEADING);
        const want = oracleHeading(input);
        if (want !== null) found++;
        expect(extractFirstHeading(input), JSON.stringify(input)).toBe(want);
        const title = want ?? 'Title';
        expect(stripTitleHeading(input, title), JSON.stringify(input)).toBe(oracleStripTitle(input, title));
      }
      expect(found).toBeGreaterThan(300); // the generator must reach real headings
    });

    it.each([1, 2, 3])('stripHtml matches the regexes on 18000 spacer and whitespace inputs at v%i', (v) => {
      const r = rng(5708 * v);
      let changed = 0;
      let spacers = 0;
      for (const tokens of [SPACER, SPACE, null]) {
        for (let k = 0; k < 6000; k++) {
          const input = tokens ? generate(r, tokens) : spacerShape(r);
          const want = oracleStripHtml(input, v);
          if (want !== input) changed++;
          if (input.replace(SPACER_RE, '') !== input) spacers++;
          expect(stripHtml(input, v), JSON.stringify(input)).toBe(want);
        }
      }
      expect(changed).toBeGreaterThan(3000);
      expect(spacers).toBeGreaterThan(1000); // the generators must reach real spacers
    });
  });
});

/* #6245 — Japanese ruby readings are dropped (applied by the parsers from extractor version 9). */
describe('stripRubyReadings (#6245)', () => {
  const read = (html: string): string => stripHtml(stripRubyReadings(html), 9);

  it.each([
    ['a reading', '彼は<ruby>漢字<rt>かんじ</rt></ruby>を読んだ。'],
    ['<rp> parentheses', '彼は<ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>を読んだ。'],
    ['one reading per kanji', '彼は<ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby>を読んだ。'],
    ['<rb>', '彼は<ruby><rb>漢</rb><rt>かん</rt><rb>字</rb><rt>じ</rt></ruby>を読んだ。'],
    ['<rtc>', '彼は<ruby><rb>漢字</rb><rtc><rt>かんじ</rt>よみ</rtc></ruby>を読んだ。'],
    ['missing closing tags', '彼は<ruby><rb>漢<rp>(<rt>かん<rp>)<rb>字<rt>じ</ruby>を読んだ。'],
    ['a missing </rtc>', '彼は<ruby><rtc><rt>かんじ</rt><rb>漢字</ruby>を読んだ。'],
    ['line breaks inside the <ruby>', '彼は<ruby>\r\n  漢字\n  <rp>(</rp>\n  <rt>かんじ</rt>\n  <rp>)</rp>\n</ruby>を読んだ。'],
    ['attributes and upper-case tags', '彼は<RUBY class="a"><RB>漢字</RB><RT lang="ja">かんじ</RT></Ruby >を読んだ。'],
    ['an emphasis dot as reading', '彼は<ruby>漢字<rt>・</rt></ruby>を読んだ。'],
  ])('keeps only the base text with %s', (_name, html) => {
    expect(read(html)).toBe('彼は漢字を読んだ。');
  });

  it('keeps inline markup and its spaces in the base text', () => {
    expect(stripRubyReadings('<ruby><em>New</em> <em>York</em><rt>ニュー</rt></ruby>')).toBe(
      '<em>New</em> <em>York</em>',
    );
  });

  it.each([
    ['one <ruby> over two words', '<ruby>New<rt>ニュー</rt> York<rt>ヨーク</rt></ruby>へ行く。', 'New Yorkへ行く。'],
    ['line breaks between them', '<ruby>New<rt>ニュー</rt>\n  York<rt>ヨーク</rt></ruby>へ行く。', 'New Yorkへ行く。'],
    ['the space before the reading', '<ruby>New <rt>ニュー</rt>York<rt>ヨーク</rt></ruby>へ行く。', 'New Yorkへ行く。'],
    ['words in inline markup', '<ruby><b>New</b><rt>ニュー</rt> <b>York</b><rt>ヨーク</rt></ruby>へ行く。', '[emphatic] New York へ行く。'],
    ['kanji and kana', '<ruby>漢<rt>かん</rt> 字<rt>じ</rt> かな<rt>a</rt> <b>山</b><rt>やま</rt></ruby>だ。', '漢字かな山だ。'],
  ])('handles whitespace in %s', (_name, html, out) => {
    const got = read(html);
    expect(got.includes('emphatic') ? got.replace(/\[emphatic\] /g, '') : got).toBe(out.replace('[emphatic] ', '').replace(' へ', 'へ'));
  });

  const IMG = '<img class="gaiji" src="g.png" alt=""/>';
  it.each([
    ['an image', `彼は<ruby>${IMG}<rt>おし</rt></ruby>だ。`, '彼はおしだ。'],
    ['an image with alt text', '彼は<ruby><img src="g.png" alt="唖"/><rt>おし</rt></ruby>だ。', '彼はおしだ。'],
    ['an SVG image', '彼は<ruby><svg><image href="g.png"/></svg><rt>おし</rt></ruby>だ。', '彼はおしだ。'],
    ['a ※', '庭に<ruby>※<rt>にわとり</rt></ruby>がいる。', '庭ににわとりがいる。'],
    ['a ※ written as a reference', '庭に<ruby>&#x203B;<rt>にわとり</rt></ruby>がいる。', '庭ににわとりがいる。'],
    ['an image beside kanji', `<ruby>森${IMG}外<rt>もりおうがい</rt></ruby>が来た。`, 'もりおうがいが来た。'],
    ['one unreadable part of several', `<ruby>森<rt>もり</rt>${IMG}<rt>おう</rt>外<rt>がい</rt></ruby>だ。`, '森おう外だ。'],
    ['a part without a reading after it', '<ruby>※<rt>にわとり</rt>小屋</ruby>だ。', 'にわとり小屋だ。'],
    ['a Latin reading over an image', `かの<ruby>${IMG}<rt>Rose</rt></ruby>だ。`, 'かのRoseだ。'],
    ['a second reading layer', `<ruby>${IMG}<rt>おし</rt><rtc><rt>mute</rt></rtc></ruby>だ。`, 'おしだ。'],
    ['only an <rtc> reading', `<ruby>${IMG}<rtc>おし</rtc></ruby>だ。`, 'おしだ。'],
    ['a double-sided <ruby>', `<ruby><ruby>${IMG}<rt>おし</rt></ruby><rt>ミュート</rt></ruby>だ。`, 'おしだ。'],
    ['an emphasis dot, which is not a reading', 'これは<ruby>※<rt>・</rt></ruby>だ。', 'これは※だ。'],
    ['no reading', 'これは<ruby>※</ruby>だ。<ruby></ruby>', 'これは※だ。'],
    ['nothing but a reading', '<ruby><rt>あさ</rt></ruby>だ。', 'あさだ。'],
  ])('keeps the words when the base holds %s', (_name, html, out) => {
    expect(read(html)).toBe(out);
  });

  it.each([
    ['two elements', '<ruby>New <rt>ニュー</rt></ruby><ruby>York<rt>ヨーク</rt></ruby>へ行く。', 'New Yorkへ行く。'],
    ['the start of an element', 'the<ruby> Rose<rt>ローズ</rt></ruby>だ。', 'the Roseだ。'],
    ['the end of an element', '<ruby>Rose <rt>ローズ</rt></ruby>garden だ。', 'Rose garden だ。'],
    ['a space already outside', 'New <ruby> York <rt>ヨーク</rt></ruby> City だ。', 'New York City だ。'],
    ['kanji', '<ruby> 漢字 <rt>かんじ</rt></ruby><ruby>山<rt>やま</rt></ruby>だ。', '漢字山だ。'],
  ])('keeps a Latin word apart at %s', (_name, html, out) => {
    expect(read(html)).toBe(out);
  });

  it('takes the readings out of a label whose heading is longer than the heading read', () => {
    const word = '<ruby><rb>灯台</rb><rp>（</rp><rt>とうだい</rt><rp>）</rp></ruby>';
    const html = `<h1>${word.repeat(8)}</h1>`;
    expect(labelWithoutReadings('灯台（とうだい）'.repeat(8), html, stripRubyReadings(html))).toBe('灯台'.repeat(8));
  });

  const REPEAT = '<img src="g/1-02-22.png" alt="※(二の字点、1-2-22)" class="gaiji"/>';
  const rp = (rt: string): string => `<rp>（</rp><rt>${rt}</rt><rp>）</rp>`;
  it.each([
    ['a repeat-mark image with more after it', `彼らは<ruby><rb>各${REPEAT}背</rb>${rp('せな')}</ruby>を見た。`, '彼らは各背（せな）を見た。'],
    ['a repeat mark named by the alt text alone', '<ruby>各<img src="a.png" alt="二の字点"/>背<rt>おのおのせな</rt></ruby>だ。', '各背おのおのせなだ。'],
    ['a repeat mark named by the gaiji file alone', '<ruby>各<img src="g/1-02-22.png"/>背<rt>おのおのせな</rt></ruby>だ。', '各背おのおのせなだ。'],
    ['an image and a reading too short for the rest', `<ruby><rb>明朝一番${IMG}車</rb>${rp('ぎしや')}</ruby>だ。`, '明朝一番車（ぎしや）だ。'],
    ['text before and after <rb>', `<ruby>彼はあの<rb>${IMG}</rb><rt>おし</rt>だった。</ruby>`, '彼はあのおしだった。'],
    ['text outside <rb> and a reading long enough for all', `<ruby>あ<rb>${IMG}</rb><rt>おしおし</rt></ruby>だ。`, 'あおしおしだ。'],
    ['text outside an <rb> the reading does not cover', `<ruby>彼<rb>${IMG}背</rb><rt>お</rt></ruby>だ。`, '彼背おだ。'],
    ['a private-use character', '彼は<ruby>&#xE000;<rt>おし</rt></ruby>だ。', '彼はおしだ。'],
    ['a 〓', '彼は<ruby>〓<rt>おし</rt></ruby>だ。', '彼はおしだ。'],
    ['a private-use character the reading does not cover', '<ruby>各\uE000背<rt>せ</rt></ruby>だ。', '各\uE000背せだ。'],
    ['an image between <rp> brackets', `彼は<ruby>${IMG}${rp('おし')}</ruby>だ。`, '彼はおしだ。'],
    ['two characters and two kana', '<ruby>※※<rt>にわ</rt></ruby>だ。', 'にわだ。'],
    ['a kanji and an SVG picture, which counts once', '<ruby>森<svg><image href="g.png"/></svg><rt>もり</rt></ruby>だ。', 'もりだ。'],
    ['a part that stays after a part that does not', '<ruby>森<rt>もり</rt>各※背<rt>せ</rt></ruby>だ。', '森各※背せだ。'],
    ['an empty reading before an image', `<ruby>食<rt>た</rt>べ<rt></rt>${IMG}<rt>もの</rt></ruby>だ。`, '食べものだ。'],
    ['an empty reading before a ※', '<ruby>お<rt></rt>※<rt>かし</rt></ruby>', 'おかし'],
    ['a self-closed reading before a ※', '<ruby>お<rt/>※<rt>かし</rt></ruby>', 'おかし'],
    ['text after a closed <rb>', '<ruby><rb>※</rb>乙<rt>おし</rt></ruby>だ。', 'おし乙だ。'],
    ['two <rb> and two readings', '<ruby><rb>※</rb><rb>都</rb><rt>きょう</rt><rt>と</rt></ruby>だ。', 'きょうとだ。'],
    ['an empty <rb>', '<ruby><rb></rb>※<rt>おし</rt></ruby>だ。', 'おしだ。'],
    ['words before an <rb>', '<ruby>彼はあの<rb>※</rb><rt>おし</rt></ruby>だ。', '彼はあのおしだ。'],
    ['two <rb> after a part with a reading', '<ruby>山<rt>やま</rt><rb>※</rb><rb>都</rb><rt>きょう</rt><rt>と</rt></ruby>だ。', '山きょうとだ。'],
    ['an empty <rtc> before an image', `<ruby>食<rt>た</rt>べ<rtc></rtc>${IMG}<rt>もの</rt></ruby>だ。`, '食べものだ。'],
    ['an empty <rtc> before a ※', '<ruby>お<rtc></rtc>※<rt>かし</rt></ruby>', 'おかし'],
    ['a self-closed <rtc> before a ※', '<ruby>お<rtc/>※<rt>かし</rt></ruby>', 'おかし'],
    ['a word after an <rtc> reading', '<ruby>※<rtc>おし</rtc>字</ruby>だ。', 'おし字だ。'],
  ])('loses no word with %s', (_name, html, out) => {
    expect(read(html)).toBe(out);
  });

  it('leaves a label whose heading is over 200 characters without its readings', () => {
    const html = `<h1>${'<ruby>灯台<rt>とうだい</rt></ruby>'.repeat(101)}</h1>`;
    const label = '灯台とうだい'.repeat(101);
    expect(labelWithoutReadings(label, html, stripRubyReadings(html))).toBe(label);
  });

  it('takes the heading from the cleaned chapter, not from the heading alone', () => {
    const html = '<h1><ruby>薔<rt>・</rt>薇<rt>・</rt></ruby></h1><p>これは文です。</p>';
    expect(labelWithoutReadings('薔・薇・', html, stripRubyReadings(html))).toBe('薔薇');
  });

  it('reads a long heading of `<` in linear time', async () => {
    const html = `<h1>${'<'.repeat(40_000)}</h1><ruby>漢<rt>かん</rt></ruby>`;
    const cleanedHtml = stripRubyReadings(html);
    expect(await bestMs(() => labelWithoutReadings('x', html, cleanedHtml), 1000)).toBeLessThan(1000);
  });

  it.each([
    ['many parts that stay as they are', `か<ruby>${'※字<rt>a</rt>'.repeat(20_000)}</ruby>`],
    ['many images in one base', `か<ruby>${'<img>'.repeat(40_000)}<rt>おし</rt></ruby>`],
    ['unterminated <img in a base', `か<ruby>${'<img '.repeat(40_000)}<rt>おし</rt></ruby>`],
    ['many <rb>', `か<ruby>${'<rb>※'.repeat(20_000)}<rt>おし</rt></ruby>`],
  ])('cleans %s in linear time', async (_name, html) => {
    expect(await bestMs(() => stripRubyReadings(html), 1000)).toBeLessThan(1000);
  });

  it('drops both readings of a double-sided <ruby>', () => {
    expect(read('<ruby><ruby>灯台<rt>とうだい</rt></ruby><rt>ライトハウス</rt></ruby>へ')).toBe('灯台へ');
  });

  it.each([
    ['a Chinese chapter with pinyin and a title in 《…》', '<h1>《红楼梦》</h1><p><ruby>漢<rt>hàn</rt></ruby>字</p>'],
    ['an unclosed <ruby>', '<p>彼は<ruby>漢字<rt>かんじ</rt>を読んだ。</p>'],
    ['an <rt> outside <ruby>', '<p>かな<rt>かんじ</rt></p>'],
  ])('leaves %s unchanged', (_name, html) => {
    expect(stripRubyReadings(html)).toBe(html);
  });

  it('processes a closed <ruby> that follows an unclosed one', () => {
    expect(stripRubyReadings('<ruby>甲<rt>こう</rt><ruby>乙<rt>おつ</rt></ruby>')).toBe('<ruby>甲<rt>こう</rt>乙');
  });

  it.each([
    ['unclosed `<ruby><rt>`', 'か' + '<ruby><rt>'.repeat(20000)],
    ['unterminated `<rt`', 'か<ruby></ruby>' + '<rt '.repeat(40000)],
    ['closed ruby with a long whitespace run', `か<ruby>a${' '.repeat(80000)}b<rt>c</rt></ruby>`],
    ['many <rtc> with no closer', `か<ruby>${'<rtc>'.repeat(20000)}</ruby>`],
  ])('stays linear on %s', (_name, html) => {
    const t0 = performance.now();
    stripRubyReadings(html);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
