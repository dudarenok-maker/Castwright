// #5728 / #5617 — real books that threw a bare TypeError / RangeError / sax
// error out of @lingo-reader/mobi-parser instead of importing (or refusing
// with a clear 415). Unlike mobi.test.ts this drives the REAL library, on
// minimal synthetic MOBIs built in code, through the real import entry
// (`parseManuscript`, which parses in a worker thread).

import { describe, expect, it } from 'vitest';
import { buildMinimalMobi } from '../test-utils/minimal-mobi.js';
import { UnusableMediaError } from './errors.js';
import { parseManuscript } from './index.js';
import { repairTocFragment } from './mobi-library-patch.js';

const BREAK = '<mbp:pagebreak/>';

function parse(buffer: Buffer, extractorVersion = 3) {
  return parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion });
}

describe('MOBI that is zero-filled / has an empty PDB header (#5617, #5728; refused by #5705\'s library guard)', () => {
  it('refuses with an UnusableMediaError, not a DataView RangeError', async () => {
    const err = await parse(Buffer.alloc(4096, 0)).catch((e) => e);
    expect(err).toBeInstanceOf(UnusableMediaError);
    expect(err.message).toMatch(/could not be read: the file appears to be malformed/);
  });
});

describe('MOBI shorter than a PDB header and zero-filled (#5617, #5728)', () => {
  it.each([0, 1, 40, 77])('refuses a %i-byte zero-filled file with an UnusableMediaError', async (n) => {
    const err = await parse(Buffer.alloc(n, 0)).catch((e) => e);
    expect(err).toBeInstanceOf(UnusableMediaError);
    expect(err.message).toMatch(/could not be read: the file appears to be malformed/);
  });
});

describe('MOBI whose <img>/<audio> carries no recindex (#5728 null [1])', () => {
  it('imports the book, dropping only the unresolvable media tags', async () => {
    const html =
      '<html><head></head><body><p>Alpha chapter text.</p><img src="missing.png"/>' +
      `<audio src="x.mp3"></audio>${BREAK}<p>Beta chapter text.</p></body></html>`;
    const parsed = await parse(buildMinimalMobi(html));
    expect(parsed.chapters.map((c) => c.body).join('\n')).toContain('Alpha chapter text.');
    expect(parsed.chapters.map((c) => c.body).join('\n')).toContain('Beta chapter text.');
  });
});

/* A Table-of-Contents page of a MOBI is its own pagebreak-delimited chunk. The
   library re-parses that chunk as strict XML, so a chunk that opens with the
   closer of a <div> started in the previous chunk is rejected outright. */
function bookWithToc(tocBody: string): Buffer {
  const head = '<html><head><guide><reference type="toc" title="Contents" filepos=__POS__ /></guide></head><body>';
  const first = `<div><p>Front matter.</p>${BREAK}`;
  const toc = `${tocBody}${BREAK}`;
  const chapter = '<p>The only chapter body.</p></body></html>';
  const probe = head + first;
  /* filepos is an offset into the text AFTER <body>'s head; any value inside
     the TOC chunk selects it. */
  const html = (head + first + toc + chapter).replace('__POS__', String(probe.length + 2).padStart(10, '0'));
  return buildMinimalMobi(html);
}

describe('MOBI whose TOC chunk is not well-formed XML (#5728 Unexpected close tag)', () => {
  it('imports when the TOC chunk opens with a stray closing tag', async () => {
    const parsed = await parse(
      bookWithToc('</div><div><p><a filepos="0000000099">Chapter One</a></p></div>'),
    );
    expect(parsed.chapters.map((c) => c.body).join('\n')).toContain('The only chapter body.');
  });

  it('imports when a TOC anchor has no attributes at all (#5728 filepos undefined)', async () => {
    const parsed = await parse(bookWithToc('<p><a>Chapter One</a></p>'));
    expect(parsed.chapters.map((c) => c.body).join('\n')).toContain('The only chapter body.');
  });
});

describe('MOBI TOC anchors the library hands over bare (#5728 filepos undefined, object branch)', () => {
  it('imports when a TOC anchor is empty and attribute-less (parses to {})', async () => {
    const parsed = await parse(bookWithToc('<p><a></a></p>'));
    expect(parsed.chapters.map((c) => c.body).join('\n')).toContain('The only chapter body.');
  });
});

describe('MOBI with a huge malformed TOC chunk (pass-1 review: stack overflow / quadratic)', () => {
  it('imports a 16,000-paragraph TOC of unclosed <p> (was RangeError: call stack)', async () => {
    const parsed = await parse(bookWithToc('<p>Chapter text here.'.repeat(16000)));
    expect(parsed.chapters.map((c) => c.body).join('\n')).toContain('The only chapter body.');
  }, 30_000);

  it('imports a 24,000-paragraph TOC of anchors and italics', async () => {
    const parsed = await parse(
      bookWithToc('<p><a filepos=0000000099>Ch</a> some text <i>it</i> more.'.repeat(24000)),
    );
    expect(parsed.chapters.map((c) => c.body).join('\n')).toContain('The only chapter body.');
  }, 30_000);
});

describe('repairTocFragment is linear on hostile input (pass-1 and pass-2 reviews)', () => {
  /* Two kinds of check, both with a wide margin between the linear and the
     quadratic cost so a busy box cannot flip them. A shape whose linear cost is
     a few ms gets an absolute budget a hundred times that. A shape big enough to
     be noisy is judged by SCALING instead: 8x the input must cost far less than
     the 64x or more a quadratic scan takes (measured 88x and 126x; linear sits at
     6-10x in a quiet run, so the bar of 40x clears both with room). Each side is
     the best of several runs, so one stalled run cannot flip it. */
  const BUDGET_MS = 1000;
  const time = (html: string) => {
    const t0 = performance.now();
    const out = repairTocFragment(html);
    return { ms: performance.now() - t0, out };
  };
  const scalesLinearly = (shape: (n: number) => string, n: number) => {
    const small = shape(n);
    const large = shape(8 * n);
    let smallMs = Infinity;
    for (let i = 0; i < 3; i++) smallMs = Math.min(smallMs, time(small).ms);
    let largeMs = Infinity;
    for (let i = 0; i < 2; i++) largeMs = Math.min(largeMs, time(large).ms);
    expect(largeMs / Math.max(smallMs, 10)).toBeLessThan(40);
  };

  it('1.1 MB of unclosed <p> after a stray closer', () => {
    scalesLinearly((n) => '</div>' + '<p>Some text <i>it</i> more.'.repeat(n), 5_000);
  });

  it('220 KB of unclosed <p> then as many stray closers', () => {
    scalesLinearly((n) => '<p>x'.repeat(n) + '</font>'.repeat(n), 2_500);
  });

  /* A non-<p> opener never closes implicitly, so these stacks really get deep:
     a closer lookup that lower-cases the stack, or a stray-closer check that walks
     it, costs O(depth) each and is quadratic here. */
  it('unclosed <b><i> pairs then a <b> closer for each', () => {
    scalesLinearly((n) => '<b><i>'.repeat(n) + '</b>'.repeat(n), 2_500);
  });

  it('220 KB of unclosed <b> then as many stray closers of another name', () => {
    scalesLinearly((n) => '<b>'.repeat(n) + '</i>'.repeat(n), 5_000);
  });

  it('a lone "<" followed by 160K word characters', () => {
    expect(time('<' + 'a'.repeat(160_000)).ms).toBeLessThan(BUDGET_MS);
  });

  it('thousands of unterminated quoted attributes', () => {
    expect(time('<a b="x '.repeat(40_000)).ms).toBeLessThan(BUDGET_MS);
  });

  /* An opener with no terminator after it used to scan to the end of the chunk,
     once per opener. The four kinds below measured 24 s, 40 s, 12 s and 8 s at
     these sizes before the fix. The `<!x` run starts with a stray closer so the
     library's strict parser stops at once: that parser is itself quadratic on a
     long unterminated `<!x...` (the library pays the same on main), and this test
     is about the repair scan. */
  it.each([
    ['unterminated comments', (n: number) => '<!--'.repeat(n), 20_000],
    ['unterminated CDATA sections', (n: number) => '<![CDATA['.repeat(n), 20_000],
    ['unterminated <! declarations', (n: number) => '</x>' + '<!x'.repeat(n), 20_000],
    ['unterminated <? instructions', (n: number) => '<?'.repeat(n), 30_000],
    ['comment openers each followed by a stray >', (n: number) => '<p><!--c>x</p>'.repeat(n), 20_000],
  ])('%s', (_n, shape, n) => {
    expect(time(shape(n)).ms).toBeLessThan(BUDGET_MS);
  });

  /* A plain indexOf per opener is quadratic, but a needle whose first character
     never occurs in the run (`]` among `<![CDATA[`, `>` among `<!x`) is searched at
     memchr speed, so the absolute budget above cannot see it. Scaling can. */
  it.each([
    ['CDATA openers with no end', (n: number) => '<![CDATA['.repeat(n)],
    ['<! declarations with no end', (n: number) => '</x>' + '<!x'.repeat(n)],
    ['<? instructions with no end', (n: number) => '<?'.repeat(n)],
  ])('scales linearly on %s', (_n, shape) => {
    scalesLinearly(shape, 20_000);
  });

  it('gives up (undefined) past the nesting bound instead of building a deep tree', () => {
    expect(repairTocFragment('<div>'.repeat(5000))).toBeUndefined();
  });

  it('gives up on a well-formed chunk nested past the bound (the library recurses once per level)', () => {
    expect(repairTocFragment('<div>'.repeat(5000) + '</div>'.repeat(5000))).toBeUndefined();
  });

  it('closes an open <p> when the next <p> opens, so paragraphs do not nest', () => {
    expect(repairTocFragment('<p>A<p>B</div>')).toBe('<p>A</p><p>B</p>');
  });
});

describe('repairTocFragment branches pinned by pass-2 mutants', () => {
  it('terminates on a stray closer after a balanced pair (<p>A</p></p>)', () => {
    expect(repairTocFragment('<p>A</p></p>')).toBe('<p>A</p>');
  });

  it('closes a differently-cased opener with the opener\'s own spelling', () => {
    expect(repairTocFragment('<P><a filepos=1>A</a></p>')).toBe('<P><a filepos="1">A</a></P>');
  });

  it('drops a comment that ends in three hyphens', () => {
    expect(repairTocFragment('<p><!-- x ---><a filepos=1>A</a></p>')).toBe('<p><a filepos="1">A</a></p>');
  });
});

describe('MOBI TOC chunks that used to kill the import (pass-2 review)', () => {
  it.each([
    ['a stray closer then bare text', '</div>Contents'],
    ['a stray closer then a newline', '</div>\n'],
    ['stray closers around text', '</div></div>Table of Contents</font>'],
    ['bare text with a bare ampersand', 'Contents & Index'],
    ['well-formed bare text', 'Contents'],
    ['a lone comment', '<!-- toc -->'],
    ['a NUL character reference', '<p>Part &#0; one</p>'],
    ['a character reference past U+10FFFF', '<p>Part &#1114112; one</p>'],
    ['attributes with no space between them', '<p><a b="1"c="2" filepos="0000000099">x</a></p>'],
    ['an element named _ (the xml2js text key)', '<_/>'],
    ['an anchor then an empty element named _', '<p><a filepos=0000000099>One</a><_/></p>'],
    ['an element named _ with text inside', '<p><_>x</_></p>'],
    ['40,000 unterminated comment openers', '<!--'.repeat(40_000)],
    ['40,000 unterminated CDATA openers', '<![CDATA['.repeat(40_000)],
  ])('imports with %s as the TOC chunk', async (_n, toc) => {
    const parsed = await parse(bookWithToc(toc));
    expect(parsed.chapters.map((c) => c.body).join('\n')).toContain('The only chapter body.');
  }, 30_000);

  it('drops the TOC (undefined) when the repaired chunk still fails the strict parse', () => {
    expect(repairTocFragment('<p>Part &#1114112; one</p>')).toBeUndefined();
    // `&#0;` is XML-illegal but repairable: the raw character is written in its place.
    expect(repairTocFragment('<p>Part &#0; one</p>')).toBe('<p>Part \u0000 one</p>');
  });

  it('spaces attributes that run together', () => {
    expect(repairTocFragment('<a b="1"c="2">x</a>')).toBe('<a b="1" c="2">x</a>');
  });
});

describe('repairTocFragment returns what the library already accepts verbatim (pass-2 review)', () => {
  it.each([
    ['a named HTML entity', '<p>One&mdash;Two</p>'],
    ['another named entity', '<p>caf&eacute; &nbsp; &rsquo;</p>'],
    ['a void tag with its own closer', '<p>A<br></br>B</p>'],
    ['an empty comment', '<p><!----></p>'],
    ['whitespace after the <', '< p>A</p>'],
    ['a processing instruction', '<p><?pi x?>A</p>'],
  ])('%s', (_n, ok) => {
    expect(repairTocFragment(ok)).toBe(ok);
  });
});

describe('repairTocFragment (#5728)', () => {
  it('leaves a well-formed chunk untouched, byte for byte', () => {
    const ok = '<p height="0pt"><a filepos="0000000103"><b>Title</b></a></p><br/>';
    expect(repairTocFragment(ok)).toBe(ok);
  });

  it.each([
    ['an unquoted filepos (Kindlegen output; the library quotes it itself)', '<p><a filepos=0000000103>T</a></p>'],
    ['an upper-case unquoted FILEPOS (the library lowercases it)', '<p><a FILEPOS=0000000103>T</a></p>'],
    ['a > inside a quoted attribute value', '<p><a title="a > b" filepos="0000000103">Title</a></p>'],
    ['a CDATA section', '<p><a filepos="0000000103"><![CDATA[Title]]></a></p>'],
    ['a comment', '<p><!-- note --><a filepos="0000000103">T</a></p>'],
    ['nested paragraphs', '<p><p>A</p></p>'],
  ])('leaves a chunk the library already accepts untouched: %s', (_n, ok) => {
    expect(repairTocFragment(ok)).toBe(ok);
  });

  it('matches closing tags case-insensitively', () => {
    expect(repairTocFragment('<P>A<b>x</p>y')).toBe('<P>A<b>x</b></P>y');
  });

  it.each([
    ['a stray leading closer', '</div><p>A</p>'],
    ['a stray trailing closer', '<p>A</p></div>'],
    ['unclosed tags at the end', '<div><p>A</p>'],
    ['an unclosed void tag', '<p>A<br>B</p>'],
    ['an unquoted attribute', '<p><a href=x>A</a></p>'],
    ['a bare ampersand', '<p>A & B</p>'],
    ['a mis-nested closer', '<div><p>A</div>'],
    ['a comment holding a double hyphen', '<p><!-- a -- b -->A</p>'],
  ])('repairs %s into XML the strict parser accepts', (_n, html) => {
    const fixed = repairTocFragment(html)!;
    expect(fixed).not.toBe(html);
    /* Same open/close sequence a strict parser needs: every opener closed. */
    const names = [...fixed.matchAll(/<(\/?)([a-z]+)[^<>]*?(\/?)>/g)];
    const stack: string[] = [];
    for (const [, close, name, self] of names) {
      if (self) continue;
      if (close) expect(stack.pop()).toBe(name);
      else stack.push(name);
    }
    expect(stack).toEqual([]);
  });
});
