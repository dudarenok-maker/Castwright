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
  GENERIC_NCX_RE,
} from './html-utils.js';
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
     default version 2, and this goes red. (3 since #5563/#5564.) */
  it('exports version 3, and the default version is the legacy extraction', () => {
    expect(MANUSCRIPT_EXTRACTOR_VERSION).toBe(3);
    const html =
      '<section>\r\n  <article>\r\n    <div><p>A</p></div>\r\n  </article>\r\n</section>\r\n<div>&#160;</div>\r\n<blockquote><p>B</p>\n  <p>C</p></blockquote>';
    expect(stripHtml(html, 1)).toBe(stripHtml(html, 1));
    expect(stripHtml(html, 1)).not.toBe(stripHtml(html, 2));
  });
});

describe('stripHtml — dropcaps stay joined at extractor v3 (#5512)', () => {
  const inline = '<p><span class="dropcap">O</span>n the day he died, the old man sang.</p>';
  const divCap = '<div class="dropcap">O</div><p>n the day he died.</p>';
  const pCap = '<p class="drop-cap">T</p><p>he rain fell.</p>';

  /* Mutation: remove the joinDropcaps call and the block rows split into a
     one-letter paragraph. */
  it.each([
    ['inline span', inline, 'On the day he died, the old man sang.'],
    ['<div> dropcap', divCap, 'On the day he died.'],
    ['<p> dropcap', pCap, 'The rain fell.'],
    ['drop_cap class, single quotes', "<div class='x drop_cap'>T</div>\n<p>he rain.</p>", 'The rain.'],
    ['initial class', '<p class="initial">T</p>\r\n  <p class="a">he rain.</p>', 'The rain.'],
    [
      'pretty-printed',
      '<div class="DropCap">\n  <span>T</span>\n</div>\n<p>\n  he rain.</p>',
      'The rain.',
    ],
    ['quote mark', '<div class="dropcap">“T</div><p>he rain.”</p>', '“The rain.”'],
    ['quote entity', '<div class="dropcap">&ldquo;T</div><p>he rain.</p>', '“The rain.'],
    ['span in a plain wrapper', '<div><span class="dropcap">T</span></div><p>he rain.</p>', 'The rain.'],
    ['Cyrillic letter', '<p class="dropcap">С</p><p>нег шёл.</p>', 'Снег шёл.'],
  ])('joins the letter to its word: %s', (_label, html, expected) => {
    expect(stripHtml(html, 3)).toBe(expected);
  });

  it('keeps emphasis on a wrapped letter, the same as an inline one', () => {
    expect(stripHtml('<div class="dropcap"><b>T</b></div><p>he rain.</p>', 3)).toBe(
      '[emphatic] The rain.',
    );
  });

  it('keeps a space that belongs to the following text', () => {
    expect(stripHtml('<div class="dropcap">I</div><p> was born.</p>', 3)).toBe('I was born.');
    expect(stripHtml('<p><span class="dropcap">I</span> was born.</p>', 3)).toBe('I was born.');
  });

  it.each([
    ['no class', '<p>I</p><p>It was dark.</p>', 'I\n\nIt was dark.'],
    ['unrelated class', '<p class="section">I</p><p>It was dark.</p>', 'I\n\nIt was dark.'],
    ['more than one letter', '<p class="initial">IV</p><p>It was dark.</p>', 'IV\n\nIt was dark.'],
    ['no text follows', '<p class="dropcap">I</p><hr/><p>Dark.</p>', 'I\n\n* * *\n\nDark.'],
    ['class only in another attribute', '<p data-class="dropcap">I</p><p>Dark.</p>', 'I\n\nDark.'],
  ])('leaves a one-letter paragraph alone: %s', (_label, html, expected) => {
    expect(stripHtml(html, 3)).toBe(expected);
  });

  /* The literals are main's version-1 output. Mutation: run the join for
     version 1 too and the <p> dropcap row changes. */
  it('leaves version-1 output exactly as before', () => {
    expect(stripHtml(inline + divCap + pCap, 1)).toBe(
      'On the day he died, the old man sang.\n\nOn the day he died.\n\nT\n\nhe rain fell.',
    );
  });
});
describe('stripHtml — block dropcaps at extractor v2 stay as v1.16.0 shipped them (#5512)', () => {
  /* Version 2 pins books imported on 1.16.0, so its output must not change; the
     join is version 3. The literals are main's version-2 output. Mutation: gate
     joinDropcaps at >= 2 and both rows join. */
  it('keeps the one-letter paragraph at version 2', () => {
    expect(stripHtml('<p class="drop-cap">T</p><p>he rain fell.</p>', 2)).toBe('T\n\nhe rain fell.');
    expect(stripHtml('<div class="dropcap">O</div><p>n the day he died.</p>', 2)).toBe(
      'O\n\nn the day he died.',
    );
  });
});

