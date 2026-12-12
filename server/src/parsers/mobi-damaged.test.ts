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

describe('MOBI that is zero-filled / has an empty PDB header (#5617, #5728)', () => {
  it('refuses with an UnusableMediaError, not a DataView RangeError', async () => {
    const err = await parse(Buffer.alloc(4096, 0)).catch((e) => e);
    expect(err).toBeInstanceOf(UnusableMediaError);
    expect(err.message).toMatch(/damaged|incomplete|re-download/i);
  });
});

describe('MOBI shorter than a PDB header and zero-filled (#5617, #5728)', () => {
  it.each([0, 1, 40, 77])('refuses a %i-byte zero-filled file with an UnusableMediaError', async (n) => {
    const err = await parse(Buffer.alloc(n, 0)).catch((e) => e);
    expect(err).toBeInstanceOf(UnusableMediaError);
    expect(err.message).toMatch(/damaged|incomplete|re-download/i);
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

describe('repairTocFragment is linear on hostile input (pass-1 review)', () => {
  const BUDGET_MS = 500;
  const time = (html: string) => {
    const t0 = performance.now();
    const out = repairTocFragment(html);
    return { ms: performance.now() - t0, out };
  };

  it('1.1 MB of unclosed <p> after a stray closer', () => {
    const { ms } = time('</div>' + '<p>Some text <i>it</i> more.'.repeat(40_000));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('220 KB of unclosed <p> then as many stray closers', () => {
    const { ms } = time('<p>x'.repeat(20_000) + '</font>'.repeat(20_000));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('a lone "<" followed by 160K word characters', () => {
    const { ms } = time('<' + 'a'.repeat(160_000));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('thousands of unterminated quoted attributes', () => {
    const { ms } = time('<a b="x '.repeat(40_000));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('gives up (undefined) past the nesting bound instead of building a deep tree', () => {
    expect(repairTocFragment('<div>'.repeat(5000))).toBeUndefined();
  });

  it('closes an open <p> when the next <p> opens, so paragraphs do not nest', () => {
    expect(repairTocFragment('<p>A<p>B</div>')).toBe('<p>A</p><p>B</p>');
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
