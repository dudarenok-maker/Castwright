/* #5734 — legacy MOBI chapter titles come from the TOC only at extractor v4.
   Real @lingo-reader/mobi-parser (no mock), through the parse-worker path.
   Fixture: synthetic legacy MOBI; no corpus bytes. */
import { describe, it, expect } from 'vitest';
import { parseManuscript } from './index.js';
import { buildTocMobi, TOC_MOBI_TITLES_LEGACY, TOC_MOBI_TITLES_V4 } from '../test-utils/toc-mobi.js';

const parse = (extractorVersion: number) =>
  parseManuscript({ buffer: buildTocMobi(), fileName: 'book.mobi', extractorVersion });

describe('legacy MOBI TOC titles (#5734)', () => {
  it('R1: v4 gives the TOC titles', async () => {
    const r = await parse(4);
    expect(r.chapters.map((c) => c.title)).toEqual(TOC_MOBI_TITLES_V4);
    expect(r.chapters.map((c) => c.titleSynthesized === true)).toEqual([true, true, false, false]);
  });

  it.each([1, 2, 3])('R2: v%i keeps today\'s synthesized titles', async (v) => {
    const r = await parse(v);
    expect(r.chapters.map((c) => c.title)).toEqual(TOC_MOBI_TITLES_LEGACY);
    expect(r.chapters.every((c) => c.titleSynthesized === true)).toBe(true);
  });

  it('R3: with no leading heading, bodies and sourceText are identical at v3 and v4', async () => {
    /* The fixture has no heading, so no heading is stripped from a body. R8 pins
       the heading case, where a body can change. */
    const v3 = await parse(3);
    const v4 = await parse(4);
    expect(v4.chapters.map((c) => c.body)).toEqual(v3.chapters.map((c) => c.body));
    expect(v4.sourceText).toBe(v3.sourceText);
  });

  /* The library's label is the anchor's own text nodes only, so inline markup
     inside the anchor truncated it ("1.") or dropped it (undefined). */
  it('R5: an anchor with inline markup titles with its full text in document order', async () => {
    const buffer = buildTocMobi(['1. <i>The Lamp at Dusk</i>', '<b>2</b> The Long Tide']);
    const r = await parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion: 4 });
    expect(r.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', '1. The Lamp at Dusk', '2 The Long Tide']);
  });

  it('R6: an anchor holding only a child element still titles', async () => {
    const buffer = buildTocMobi(['<b>The Lamp at Dusk</b>', '<font size="2"><i>The Long</i> Tide &amp; Co</font>']);
    const r = await parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion: 4 });
    expect(r.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'The Lamp at Dusk', 'The Long Tide & Co']);
  });

  /* A plain label (no inner markup) keeps its raw line breaks unless the label map
     collapses whitespace, as the flatten does for a markup label. */
  it('R9: a plain anchor label with a line break and a run of spaces titles single-spaced', async () => {
    const buffer = buildTocMobi(['The Lamp\r\nat   Dusk', 'The Long Tide']);
    const r = await parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion: 4 });
    expect(r.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'The Lamp at Dusk', 'The Long Tide']);
  });

  it.each([1, 2, 3])('R7: markup anchors leave v%i output untouched', async (v) => {
    const buffer = buildTocMobi(['1. <i>The Lamp at Dusk</i>', '<b>2</b> The Long Tide']);
    const r = await parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion: v });
    expect(r.chapters.map((c) => c.title)).toEqual(TOC_MOBI_TITLES_LEGACY);
  });

  /* A body moves at v4 exactly when its leading heading is not contained in the
     new TOC title: v3 titled the chapter with the heading and stripped it from
     the body; v4 titles it from the TOC, so the heading stays in the body. A
     heading its new title contains is stripped at both. */
  it('R8: a leading heading absent from the new title stays in the body at v4; a contained one does not move', async () => {
    const buffer = buildTocMobi(
      ['The Lamp at Dusk', 'Chapter Two'],
      ['<h2>Chapter One</h2><p>Chapter A body.</p>', '<h2>Chapter Two</h2><p>Chapter B body.</p>'],
    );
    const at = (extractorVersion: number) => parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion });
    const v3 = await at(3);
    const v4 = await at(4);
    expect(v3.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter One', 'Chapter Two']);
    expect(v4.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'The Lamp at Dusk', 'Chapter Two']);
    expect(v3.chapters[2].body).toBe('Chapter A body.');
    expect(v4.chapters[2].body).toBe('Chapter One\n\nChapter A body.');
    expect(v4.chapters[3].body).toBe(v3.chapters[3].body);
    expect(v3.chapters[3].body).toBe('Chapter B body.');
  });

  /* A TOC chunk the library accepts must never become one it rejects: a flatten
     that mis-pairs these shapes turned a book that opened (v1-3 included) into a
     415. Each row is valid XML the library reads on main. (The library labels an
     entry from its paragraph's first anchor, so the bookmark in row 1 leaves
     chapter A untitled; that is its own behaviour.) */
  describe('TOC shapes the flatten must not break', () => {
    const rows: Array<[string, string, string[] | null]> = [
      ['a self-closing bookmark before a markup anchor', '<p><a id="toc"/><a {A}><i>The Lamp</i></a></p><p><a {B}>The Tide</a></p>', ['Chapter 3', 'The Tide']],
      ['a self-closing bookmark in an earlier paragraph', '<p><a name="top" /></p><p><a {A}>The Lamp</a></p><p><a {B}><b>The</b> Tide</a></p>', ['The Lamp', 'The Tide']],
      ['a nested anchor', '<p><a {A}>The Lamp <a {B}>The Tide</a></a></p>', null],
      // sax 1.x strict accepts a duplicate attribute, 2.x rejects it; the patch's oracle must be the library's own sax (#6100)
      ['a duplicate attribute on an anchor', '<p><a {A} class="t" class="u">The Lamp</a></p><p><a {B}>The Tide</a></p>', ['The Lamp', 'The Tide']],
      ['a closer with a space, `</a >`', '<p><a {A}>The <i>Lamp</i></a ></p><p><a {B}>The Tide</a></p>', ['The Lamp', 'The Tide']],
    ];
    it.each(rows)('%s parses at v1-4, v3 titles as on main', async (_name, toc, v4Labels) => {
      const buffer = buildTocMobi(undefined, undefined, toc);
      const at = (extractorVersion: number) => parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion });
      for (const v of [1, 2, 3]) expect((await at(v)).chapters.map((c) => c.title)).toEqual(TOC_MOBI_TITLES_LEGACY);
      const v4 = await at(4);
      if (v4Labels) expect(v4.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', ...v4Labels]);
      else expect(v4.chapters).toHaveLength(4);
    });
  });

  /* #6733: from version 13 a filepos label that does not look like a title is
     dropped, and the chapter is titled as version 3 titled it. */
  describe('non-title TOC labels (#6733)', () => {
    const at = (buffer: Buffer, extractorVersion: number) =>
      parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion });
    const BAD_LABELS: Array<[string, string]> = [
      ['a 101-code-point label', 'x'.repeat(101)],
      ['a URL', 'http://www.example.org/'],
      ['a footnote mark', '[1]'],
      ['a line of dialogue', '- Режь пальцы!'],
    ];

    it('T1: a Contents label is dropped at 13 and kept at 12', async () => {
      const buffer = buildTocMobi(['Contents', 'The Long Tide']);
      const v13 = await at(buffer, 13);
      const v12 = await at(buffer, 12);
      expect(v13.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3', 'The Long Tide']);
      expect(v12.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'Contents', 'The Long Tide']);
    });

    it.each(BAD_LABELS)('T2: at 13, %s gives the synthesized "Chapter 3"', async (_name, label) => {
      const r = await at(buildTocMobi([label, 'The Long Tide']), 13);
      expect(r.chapters[2].title).toBe('Chapter 3');
      expect(r.chapters[2].titleSynthesized).toBe(true);
    });

    it.each([4, 5, 6, 7, 8, 9, 10, 11, 12])('T3: v%i still titles with a bad label', async (v) => {
      for (const [, label] of BAD_LABELS) {
        const r = await at(buildTocMobi([label, 'The Long Tide']), v);
        expect(r.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', label, 'The Long Tide']);
      }
    });

    it('T4: a rejected label leaves the title and body exactly as version 3 gave them', async () => {
      const buffer = buildTocMobi(
        ['Contents', 'The Long Tide'],
        ['<h2>The Real Heading</h2><p>Chapter A body.</p>', '<p>Chapter B body.</p>'],
      );
      const v3 = await at(buffer, 3);
      const v13 = await at(buffer, 13);
      expect(v13.chapters[2].title).toBe(v3.chapters[2].title);
      expect(v13.chapters[2].body).toBe(v3.chapters[2].body);
    });

    it('T5: with good labels, version 13 equals version 12', async () => {
      const v12 = await at(buildTocMobi(), 12);
      const v13 = await at(buildTocMobi(), 13);
      expect(v13.chapters.map((c) => c.title)).toEqual(v12.chapters.map((c) => c.title));
      expect(v13.chapters.map((c) => c.body)).toEqual(v12.chapters.map((c) => c.body));
      expect(v13.sourceText).toBe(v12.sourceText);
    });

    it('T6: a later label for the same chapter does not replace a rejected first one', async () => {
      const buffer = buildTocMobi(
        undefined,
        undefined,
        '<p><a {A}>Contents</a></p><p><a {A}>Good Title</a></p><p><a {B}>The Long Tide</a></p>',
      );
      const r = await at(buffer, 13);
      expect(r.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3', 'The Long Tide']);
    });
  });

  it('R4: the fixture is not vacuous (v4 titles differ from v3)', async () => {
    const v3 = await parse(3);
    const v4 = await parse(4);
    expect(v4.chapters.map((c) => c.title)).not.toEqual(v3.chapters.map((c) => c.title));
  });
});

/* #6733: a dropped front-matter label is no longer the title, so the chapter carries
   a mark that front-matter checks read instead. */
describe('legacy MOBI front-matter label mark (#6733)', () => {
  const marks = async (label: string, extractorVersion: number, body?: string) => {
    const buffer = buildTocMobi([label, 'The Long Tide'], body ? [body, '<p>Body.</p>'] : undefined);
    const r = await parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion });
    return r.chapters.map((c) => ('frontMatterLabel' in c ? c.frontMatterLabel : 'absent'));
  };
  const LONG_COPYRIGHT = 'Copyright © 2008 by Jane Example. ' + 'All rights reserved. '.repeat(5);
  const NONE = ['absent', 'absent', 'absent', 'absent'];

  it.each(['Contents', 'Table of Contents:', 'Содержание', 'Оглавление.'])(
    'marks the chapter whose label %s was dropped',
    async (label) => {
      expect(await marks(label, 13)).toEqual(['absent', 'absent', true, 'absent']);
    },
  );

  it('marks a chapter that has a heading of its own', async () => {
    const body = '<h2>Prologue</h2><p>Chapter A body.</p>';
    expect(await marks('Contents', 13, body)).toEqual(['absent', 'absent', true, 'absent']);
  });

  it.each(Array.from({ length: 12 }, (_, i) => i + 1))('version %i carries no mark', async (v) => {
    expect(await marks('Contents', v)).toEqual(NONE);
    expect(await marks(LONG_COPYRIGHT, v)).toEqual(NONE);
  });

  it.each([
    'http://www.likebook.ru/',
    '- Режь пальцы!',
    '[1]',
    'а'.repeat(101),
    'CHAPTER',
  ])('a dropped label that is not front matter sets no mark: %s', async (label) => {
    expect(await marks(label, 13)).toEqual(NONE);
  });
});

describe('legacy MOBI long numbered chapter label (#6733)', () => {
  const LABEL = `Глава 4 Философия ${'и так далее '.repeat(8)}конец`;
  const titles = async (extractorVersion: number) => {
    const buffer = buildTocMobi([LABEL, 'The Long Tide']);
    const r = await parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion });
    return r.chapters.map((c) => c.title);
  };

  it.each(Array.from({ length: 10 }, (_, i) => i + 4))('version %i titles the chapter with it', async (v) => {
    expect([...LABEL].length).toBeGreaterThan(100);
    expect((await titles(v))[2]).toBe(LABEL);
  });
});
