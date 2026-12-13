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

  it('R4: the fixture is not vacuous (v4 titles differ from v3)', async () => {
    const v3 = await parse(3);
    const v4 = await parse(4);
    expect(v4.chapters.map((c) => c.title)).not.toEqual(v3.chapters.map((c) => c.title));
  });
});
