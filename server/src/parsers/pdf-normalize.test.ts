import { describe, expect, it } from 'vitest';
import { normalizePdfText } from './pdf.js';
import { parseText } from './text.js';

/* #6046: normalizePdfText rewrites an ascending run of bare-numeral lines to "Chapter N"
   before parseText. It must leave page breaks, running page numbers and prose alone. */

const para = (seed: string, n = 6) =>
  Array.from({ length: n }, (_, i) => `${seed} sentence ${i} carries on with the story at some length here.`).join(' ');

function book(openers: string[]): string {
  return openers.map((o) => `${o}\n\n${para('Body', 16)}\n\n${para('More', 16)}\n\n${para('Last', 16)}`).join('\n\n');
}

describe('normalizePdfText (#6046)', () => {
  it('rewrites an ascending run of bare-numeral openers to "Chapter N"', () => {
    const out = normalizePdfText(book(['1', '2.', '3', '4)']));
    expect(out.split('\n').filter((l) => /^Chapter \d$/.test(l))).toEqual([
      'Chapter 1',
      'Chapter 2',
      'Chapter 3',
      'Chapter 4',
    ]);
    expect(parseText(out, { format: 'plaintext', extractorVersion: 5 }).chapters).toHaveLength(4);
  });

  it('accepts a numeral followed by a short title line', () => {
    const text = [1, 2, 3].map((n) => `${n}\nThe Title ${n}\n\n${para('Body', 16)}\n\n${para('More', 16)}\n\n${para('Last', 16)}`).join('\n\n');
    expect(normalizePdfText(text)).toContain('Chapter 2\nThe Title 2');
  });

  it('leaves a run that does not start at 1 alone (as running page numbers do not)', () => {
    const text = book(['5', '6', '7']);
    expect(normalizePdfText(text)).toBe(text);
  });

  it('rewrites each run of a book whose numbering restarts at 1 under a Part divider', () => {
    const out = normalizePdfText(`${book(['1', '2', '3'])}\n\nPart Two\n\n${book(['1', '2', '3'])}`);
    expect(out.split('\n').filter((l) => /^Chapter \d$/.test(l))).toHaveLength(6);
  });

  it('leaves an ordinary page break mid-paragraph inside a chapter alone', () => {
    const text = `${para('First', 30)}\n\n17\n\n${para('Second', 30)}\n\n${para('Third', 30)}`;
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves a line that merely starts with the word Chapter, and numerals in prose, alone', () => {
    const text = `${para('Intro')}\n\nChapter and verse were quoted at him.\n\nIn 1984 he left.\n\n2\n\n${para('Tail')}`;
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves a run of fewer than three numerals alone', () => {
    const text = book(['1', '2']);
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves non-consecutive numerals alone', () => {
    const text = book(['1', '3', '5']);
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves running page numbers (one short page of text apart) alone', () => {
    const page = (n: number) => `${para(`P${n}`, 5)}\n\n${n}`;
    const text = Array.from({ length: 12 }, (_, i) => page(i + 1)).join('\n\n');
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves a text alone that already carries Chapter N headings', () => {
    const text = `Chapter 1\n\n${para('A')}\n\nChapter 2\n\n${para('B')}\n\nChapter 3\n\n${para('C')}\n\n1\n\n${para('D')}\n\n2\n\n${para('E')}\n\n3\n\n${para('F')}`;
    expect(normalizePdfText(text)).toBe(text);
  });

  it('requires a blank line before the numeral', () => {
    const text = Array.from({ length: 4 }, (_, i) => `${para('X', 14)}\n${i + 1}\n${para('Y', 14)}`).join('\n\n');
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves a numeral inside a column of one-character lines alone', () => {
    const text = [1, 2, 3].map((n) => `${n}\nx\nx\n\n${para('Body', 60)}`).join('\n\n');
    expect(normalizePdfText(text)).toBe(text);
  });
});

/* PR #6061 review: a lone `1` is not a restart unless the run it opens grows. A stray
   numeral inside a chapter, or numbered sections inside every chapter, must not cut
   the real opener run short or stand in for it. */
describe('normalizePdfText with stray and sectioned numerals (#6046)', () => {
  const chapterLines = (out: string) => out.split('\n').filter((l) => /^Chapter \d+$/.test(l));

  it('keeps the opener run going past a stray lone 1 inside a chapter', () => {
    const text = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
      .map((n) => {
        const stray = n === 4 ? `\n\n1\nThe first rule of the house was simple enough.\n\n${para('Rule', 6)}` : '';
        /* uneven chapter lengths, so the run is not mistaken for uniform page numbers */
        return `${n}\n\n${para('Body', 18)}${stray}\n\n${para('More', 4 + 6 * n)}\n\n${para('Last', 18)}`;
      })
      .join('\n\n');
    const out = normalizePdfText(text);
    expect(chapterLines(out)).toEqual(Array.from({ length: 10 }, (_, i) => `Chapter ${i + 1}`));
    expect(parseText(out, { format: 'plaintext', extractorVersion: 5 }).chapters).toHaveLength(10);
  });

  it('keeps the chapter openers, not the numbered sections inside them', () => {
    const section = (n: number) => `${n}\n\n${para('Section', 14)}`;
    const text = [1, 2, 3, 4, 5]
      .map((n) => `${n}\n\n${para('Intro', 8)}\n\n${[1, 2, 3].map(section).join('\n\n')}`)
      .join('\n\n');
    const out = normalizePdfText(text);
    expect(chapterLines(out)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4', 'Chapter 5']);
    const chapters = parseText(out, { format: 'plaintext', extractorVersion: 5 }).chapters;
    expect(chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4', 'Chapter 5']);
  });
});

/* PR #6061 review pass 2: a numeral continues the nearest one lower that no tighter run
   has claimed, so numbered sections or list items cannot be stitched into a chain of their
   own across blocks, whatever their length. */
describe('normalizePdfText with numbered sections and lists (#6046)', () => {
  const chapterLines = (out: string) => out.split('\n').filter((l) => /^Chapter \d+$/.test(l));
  const numberedBlock = (count: number, size: number, seed: string) =>
    Array.from({ length: count }, (_, k) => `${k + 1}\n\n${para(seed, size)}`).join('\n\n');

  it.each([10, 12, 20, 30, 60, 100])(
    'rewrites only the chapter openers when each chapter holds 3 sections of %i sentences',
    (size) => {
      const text = [1, 2, 3, 4, 5, 6]
        .map((n) => `${n}\n\n${para('Intro', 8)}\n\n${numberedBlock(3, size + n, 'Section')}`)
        .join('\n\n');
      const out = normalizePdfText(text);
      expect(chapterLines(out)).toEqual([
        'Chapter 1',
        'Chapter 2',
        'Chapter 3',
        'Chapter 4',
        'Chapter 5',
        'Chapter 6',
      ]);
      /* every rewritten line is an opener: the intro follows it, never a section body */
      expect(out.match(/Chapter \d\n\nIntro sentence 0/g)).toHaveLength(6);
      const titles = parseText(out, { format: 'plaintext', extractorVersion: 5 }).chapters.map(
        (c) => c.title,
      );
      expect(titles).toEqual([
        'Chapter 1',
        'Chapter 2',
        'Chapter 3',
        'Chapter 4',
        'Chapter 5',
        'Chapter 6',
      ]);
    },
  );

  it.each([1, 2, 4, 5])(
    'keeps the openers when each chapter holds %i numbered sections',
    (sections) => {
      const text = [1, 2, 3, 4, 5, 6, 7]
        .map(
          (n) => `${n}\n\n${para('Intro', 8)}\n\n${numberedBlock(sections, 36 + 5 * n, 'Section')}`,
        )
        .join('\n\n');
      expect(chapterLines(normalizePdfText(text))).toEqual(
        [1, 2, 3, 4, 5, 6, 7].map((n) => `Chapter ${n}`),
      );
    },
  );

  it('keeps the openers when the number of sections differs from chapter to chapter', () => {
    const sections = [3, 0, 2, 4, 1, 3, 2];
    const text = sections
      .map(
        (m, i) =>
          `${i + 1}\n\n${para('Intro', 10 + 3 * i)}${m ? `\n\n${numberedBlock(m, 40 + 4 * i, 'Section')}` : ''}`,
      )
      .join('\n\n');
    expect(chapterLines(normalizePdfText(text))).toEqual(
      sections.map((_, i) => `Chapter ${i + 1}`),
    );
  });

  it('does not take the numbered sections of the last chapter for a second run', () => {
    const text = [1, 2, 3, 4, 5]
      .map((n) => `${n}\n\n${para('Intro', 8)}\n\n${numberedBlock(3, 60, 'Section')}`)
      .join('\n\n');
    expect(chapterLines(normalizePdfText(text))).toHaveLength(5);
  });

  it('leaves a how-to text of titled sections, each with numbered points, alone', () => {
    const text = Array.from(
      { length: 12 },
      (_, s) => `Heading ${s + 1}\n\n${numberedBlock(5, 5, 'Point')}`,
    ).join('\n\n');
    expect(text.length).toBeGreaterThan(19000);
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves recipes with numbered steps alone, whatever the step length', () => {
    for (const size of [5, 12, 20]) {
      const text = Array.from(
        { length: 50 },
        (_, r) => `Recipe ${r + 1}\n\n${numberedBlock(6, size, 'Step')}`,
      ).join('\n\n');
      expect(normalizePdfText(text)).toBe(text);
    }
  });
});

/* PR #6061 review: a folio drawn first on each page (a header page number) is a lone
   numeral after the page-boundary blank line, on dense pages that clear the median-gap
   bar and, with short chapter-end pages, the uniformity bar. Only page geometry tells it
   from a chapter opener: it recurs on every page. */
describe('normalizePdfText with page boundaries (#6046)', () => {
  /* pdf-parse 2 with pageJoiner '' joins pages as `${page}\n\n`. */
  function paged(pages: string[]): { text: string; pageStarts: number[] } {
    const pageStarts: number[] = [];
    let text = '';
    for (const p of pages) {
      pageStarts.push(text.length);
      text += `${p}\n\n`;
    }
    return { text, pageStarts };
  }
  const longPara = (seed: string, chars: number) => para(seed, Math.ceil(chars / 40)).slice(0, chars);

  it('leaves a header folio on every dense page alone, short chapter-end pages included', () => {
    const lengths = [3300, 3400, 900, 3200, 3500, 1500, 3300, 3400, 3200, 700, 3350, 3250];
    const { text, pageStarts } = paged(lengths.map((n, i) => `${i + 1}\n${longPara(`P${i}`, n)}`));
    expect(normalizePdfText(text, pageStarts)).toBe(text);
  });

  /* PR #6061 review pass 2: 4 chapters of 4 pages, a folio first on each text page, and
     a page without a folio after every text page (a plate facing each page) used to
     read as a median step of 2 and split the book one chapter per page. */
  function folioBook(plate: ((n: number) => string) | null, plateEvery = 1): string[] {
    const pages: string[] = [];
    for (let i = 0; i < 16; i++) {
      const ch = Math.floor(i / 4);
      const heading = i % 4 === 0 ? `CHAPTER ${['I', 'II', 'III', 'IV'][ch]}.\n` : '';
      pages.push(`${i + 1}\n${heading}${longPara(`F${i}`, i % 4 === 3 ? 900 : 3300)}`);
      if (plate && (i + 1) % plateEvery === 0) pages.push(plate(i));
    }
    return pages;
  }

  const plates: Array<[string, ((n: number) => string) | null, number]> = [
    ['no plate pages', null, 1],
    ['an empty page after every text page', () => '', 1],
    ['a captioned plate after every text page', (n) => `Plate ${n + 1}. The harbour.`, 1],
    ['a captioned plate after every 2nd text page', (n) => `Plate ${n + 1}. The harbour.`, 2],
    ['a captioned plate after every 3rd text page', (n) => `Plate ${n + 1}. The harbour.`, 3],
    ['a 260-character caption on a plate after every text page', (n) => longPara(`Cap${n}`, 260), 1],
    ['a 400-character caption on a plate after every text page', (n) => longPara(`Cap${n}`, 400), 1],
  ];
  for (const [label, plate, every] of plates) {
    it(`leaves a header folio alone with ${label}`, () => {
      const { text, pageStarts } = paged(folioBook(plate, every));
      expect(normalizePdfText(text, pageStarts)).toBe(text);
    });
  }

  it('leaves a header folio alone when a text page without a folio sits after every 3rd page', () => {
    const pages: string[] = [];
    for (let i = 0; i < 12; i++) {
      pages.push(`${i + 1}\n${longPara(`G${i}`, 3300)}`);
      if (i % 3 === 2) pages.push(longPara(`U${i}`, 3300));
    }
    const { text, pageStarts } = paged(pages);
    expect(normalizePdfText(text, pageStarts)).toBe(text);
  });

  it('rewrites 30 short run-on chapters of one to two 3000-character pages', () => {
    const chapters: string[] = [];
    for (let ch = 1; ch <= 30; ch++) {
      chapters.push(`${ch}\n${longPara(`R${ch}`, 2100 + ((ch * 1337) % 2900))}`);
    }
    const text = chapters.join('\n\n');
    const pageStarts: number[] = [];
    for (let at = 0; at < text.length; at += 3002) pageStarts.push(at);
    const out = normalizePdfText(text, pageStarts);
    expect(out.split('\n').filter((l) => /^Chapter \d+$/.test(l))).toHaveLength(30);
  });

  it('still rewrites openers that sit several pages apart', () => {
    const pages: string[] = [];
    for (let ch = 1; ch <= 3; ch++) {
      pages.push(`${ch}\n${longPara(`A${ch}`, 2700)}`, longPara(`B${ch}`, 2700), longPara(`C${ch}`, 1200));
    }
    const { text, pageStarts } = paged(pages);
    const out = normalizePdfText(text, pageStarts);
    expect(out.split('\n').filter((l) => /^Chapter \d$/.test(l))).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3']);
  });
});

/* The predecessor search must not re-scan the text between numerals. The bound is far above
   a linear pass (milliseconds) and far below the quadratic one (tens of seconds). */
describe('normalizePdfText on books with many numbered sections (#6046)', () => {
  const BOUND_MS = 3000;
  const prose = (n: number) => para('Filler', n);
  const timed = (text: string) => {
    const start = performance.now();
    const out = normalizePdfText(text);
    return { out, ms: performance.now() - start };
  };

  it('reads 60 bare-numeral chapters with 4 numbered scenes each quickly', () => {
    const parts: string[] = [];
    for (let c = 1; c <= 60; c++) {
      parts.push(String(c), prose(30));
      for (let s = 1; s <= 4; s++) parts.push(String(s), prose(30));
    }
    const { ms } = timed(parts.join('\n\n'));
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it('reads 100 recipes with 6 numbered steps each quickly', () => {
    const parts: string[] = [];
    for (let r = 1; r <= 100; r++) {
      parts.push(`Recipe ${r}`);
      for (let s = 1; s <= 6; s++) parts.push(String(s), `Step ${s} of the recipe.`);
    }
    const text = parts.join('\n\n');
    const { out, ms } = timed(text);
    expect(out).toBe(text);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it('reads one numeral 1 followed by 1500 numerals 2 quickly', () => {
    const parts = ['1', prose(30)];
    for (let i = 0; i < 1500; i++) parts.push('2', prose(30));
    const { ms } = timed(parts.join('\n\n'));
    expect(ms).toBeLessThan(BOUND_MS);
  });
});

/* PR #6061 review pass 3: every sectioned test asserts WHICH lines are rewritten (each one
   opens a chapter: the intro paragraph follows it), not only how many; a book whose
   chapters already carry real headings is left alone; a long-captioned plate is not a
   text page. Shapes are driven by a seeded generator as well as fixed fixtures. */
describe('normalizePdfText sectioned chapters, asserted by position (#6046)', () => {
  const chapterLines = (out: string) => out.split('\n').filter((l) => /^Chapter \d+$/.test(l));
  /* sections[i] numbered sections after chapter i+1's opener and intro */
  function sectioned(sections: number[], sectionSentences: (i: number) => number, intro = 8): string {
    return sections
      .map((m, i) => {
        const body = Array.from(
          { length: m },
          (_, k) => `${k + 1}\n\n${para(`Sec${i}x${k}`, sectionSentences(i))}`,
        ).join('\n\n');
        return `${i + 1}\n\n${para('Intro', intro + (i % 3))}${m ? `\n\n${body}` : ''}`;
      })
      .join('\n\n');
  }
  function expectOpenersOnly(text: string, chapters: number) {
    const out = normalizePdfText(text);
    expect(chapterLines(out)).toEqual(Array.from({ length: chapters }, (_, i) => `Chapter ${i + 1}`));
    /* every rewritten line is an opener: the intro paragraph follows it, never a section body */
    expect(out.match(/Chapter \d+\n\nIntro sentence 0/g)).toHaveLength(chapters);
    expect(parseText(out, { format: 'plaintext', extractorVersion: 5 }).chapters).toHaveLength(chapters);
  }
  /* small seeded generator (mulberry32), so a failing shape can be replayed */
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it('keeps the openers when the number of sections differs from chapter to chapter', () => {
    expectOpenersOnly(sectioned([3, 0, 2, 4, 1, 3, 2], (i) => 40 + 4 * i), 7);
  });

  it('keeps the openers when the last chapter has more sections than there are chapters', () => {
    expectOpenersOnly(sectioned([3, 3, 3, 3, 3, 7], (i) => 30 + i), 6);
  });

  it('keeps the openers of 4 chapters with 4 sections each', () => {
    expectOpenersOnly(sectioned([4, 4, 4, 4], (i) => 30 + 3 * i), 4);
  });

  it('keeps the openers of 3 parts of 10 numbered scenes each, scene sizes drawn at random', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const next = rng(seed * 7);
      const sizes = Array.from({ length: 30 }, () => 20 + Math.floor(next() * 100));
      let scene = 0;
      expectOpenersOnly(sectioned([10, 10, 10], () => sizes[scene++ % 30]), 3);
    }
  });

  it('keeps the openers of 8 near-equal chapters of 3 scenes each', () => {
    expectOpenersOnly(sectioned([3, 3, 3, 3, 3, 3, 3, 3], () => 40), 8);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'keeps the openers of a seeded book of chapters and scenes (seed %i)',
    (seed) => {
      const next = rng(seed);
      const chapters = 4 + Math.floor(next() * 12);
      const sections = Array.from({ length: chapters }, () => Math.floor(next() * 8));
      const sizes = Array.from({ length: chapters }, () => 20 + Math.floor(next() * 100));
      expectOpenersOnly(sectioned(sections, (i) => sizes[i]), chapters);
    },
  );
});

describe('normalizePdfText on a text that already has chapter headings (#6046)', () => {
  const scenes = (seed: string) =>
    [1, 2, 3].map((n) => `${n}\n\n${para(`${seed}s${n}`, 60)}`).join('\n\n');

  it.each([
    ['roman numerals', ['I', 'II', 'III', 'IV'].map((r) => `CHAPTER ${r}.`)],
    ['spelled-out numbers', ['One', 'Two', 'Three', 'Four'].map((w) => `Chapter ${w}`)],
    ['titled headings', ['IV', 'V', 'VI', 'VII'].map((r) => `CHAPTER ${r}\nThe Title Of ${r}`)],
  ])('leaves a book with %s headings and numbered scenes alone', (_label, headings) => {
    const text = headings.map((h, i) => `${h}\n\n${scenes(`H${i}`)}`).join('\n\n');
    expect(normalizePdfText(text)).toBe(text);
  });

  it('still rewrites bare numerals when the only headings are Book or Part divisions', () => {
    const divisions = ['Book One', 'Book Two', 'Part III', 'Part IV'].map((h, i) => `${h}\n\n${para(`Div${i}`, 4)}`);
    const text = `${divisions.join('\n\n')}\n\n${book(['1', '2', '3', '4'])}`;
    expect(normalizePdfText(text).split('\n').filter((l) => /^Chapter \d$/.test(l))).toHaveLength(4);
  });

  it('still rewrites bare numerals when the only headings are standalone ones', () => {
    const text = `Prologue\n\n${para('Pro')}\n\n${book(['1', '2', '3']) }\n\nEpilogue\n\n${para('Epi')}\n\nPreface\n\n${para('Pre')}`;
    expect(normalizePdfText(text)).toContain('Chapter 3');
  });
});

/* PR #6061 review pass 4: one stray page-top numeral of any value must not cut the opener
   run short, and every part of a book that restarts at 1 is rewritten, whatever sections,
   notes or a short last chapter sit around it. */
describe('normalizePdfText with strays and several runs (#6046)', () => {
  const chapterLines = (out: string) => out.split('\n').filter((l) => /^Chapter \d+$/.test(l));
  const expectRuns = (out: string, runs: number[]) => {
    const want = runs.flatMap((n) => Array.from({ length: n }, (_, i) => `Chapter ${i + 1}`));
    expect(chapterLines(out)).toEqual(want);
    /* every rewritten line is an opener: its intro follows it, never a section or a stray */
    expect(out.match(/Chapter \d+\n\nIntro sentence 0/g)).toHaveLength(want.length);
  };
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const sections = (count: number, size: (k: number) => number, seed: string) =>
    Array.from({ length: count }, (_, k) => `${k + 1}\n\n${para(`${seed}${k}`, size(k))}`).join('\n\n');
  /* one chapter: opener, intro, then optional numbered sections */
  const chapter = (n: number, intro: number, secs = '') =>
    `${n}\n\n${para('Intro', intro)}${secs ? `\n\n${secs}` : ''}`;

  /* The openers here stand apart (a blank line after them) while the stray is glued to its
     text, which is what lets the tie-break choose the opener for [5, 4] and [3, 2]. pdf-parse
     glues both, so that tie-break does not fire on its output: see the next case. */
  it.each([
    [2, 4],
    [3, 4],
    [4, 4],
    [5, 4],
    [4, 7],
    [3, 2],
    [6, 3],
  ])('keeps all 10 openers past a stray page-top %i inside chapter %i', (value, inChapter) => {
    const text = Array.from({ length: 10 }, (_, i) => i + 1)
      .map((n) => {
        const stray = n === inChapter ? `\n\n${value}\nThe house had its rules, and this was one.\n\n${para('Rule', 6)}` : '';
        return `${n}\n\n${para('Intro', 18 + (n % 4))}${stray}\n\n${para('More', 12 + 5 * n)}`;
      })
      .join('\n\n');
    expectRuns(normalizePdfText(text), [10]);
  });

  /* pdf-parse glues an opener to its first line just as it glues a stray, so a stray equal to
     the next chapter's number takes that chapter's place: the count holds, but one boundary
     lands on the stray. This pins the count and the known residue. */
  it('keeps the chapter count when openers and a stray 5 in chapter 4 are all glued to their text', () => {
    const text = Array.from({ length: 10 }, (_, i) => i + 1)
      .map((n) => {
        const stray = n === 4 ? `\n\n5\nThe house had its rules, and this was one.\n\n${para('Rule', 6)}` : '';
        return `${n}\n${para('Intro', 18 + (n % 4))}${stray}\n\n${para('More', 12 + 5 * n)}`;
      })
      .join('\n\n');
    expect(chapterLines(normalizePdfText(text))).toHaveLength(10);
  });

  it('keeps 12 openers past a stray 3 in chapter 7', () => {
    const text = Array.from({ length: 12 }, (_, i) => i + 1)
      .map((n) => {
        const stray = n === 7 ? `\n\n3\nThe house had its rules, and this was one.\n\n${para('Rule', 6)}` : '';
        return `${chapter(n, 40 + 7 * (n % 5))}${stray}`;
      })
      .join('\n\n');
    expectRuns(normalizePdfText(text), [12]);
  });

  it('rewrites both parts of a book whose chapters carry 2-3 numbered sections each, under a Part divider', () => {
    const part = (seed: string, count: number) =>
      Array.from({ length: count }, (_, i) =>
        chapter(i + 1, 10 + i, sections(2 + (i % 2), (k) => 20 + 6 * k + 3 * i, `${seed}${i}s`)),
      ).join('\n\n');
    expectRuns(normalizePdfText(`${part('A', 5)}\n\nPart Two\n\n${part('B', 4)}`), [5, 4]);
    /* untitled, the second part cannot be told from notes: only the first is read */
    expectRuns(normalizePdfText(`${part('A', 5)}\n\n${part('B', 4)}`), [5]);
  });

  /* Parts of one size, each chapter with 0-3 numbered sections of 20-80 sentences, a
     `Part N` divider above each. A part that starts right after a short last chapter reads
     as that chapter's sections, so a part is often left as bare numerals (an under-split,
     never worse than today's import): this pins that no book ends up further from its chapter
     count than the unrewritten import, never more chapters than it has, and that a minority of
     books still get every part. */
  it('never reads 2-4 equal titled parts with sections further from the truth than today, and a minority of them whole', () => {
    let all = 0;
    const seeds = 100;
    const count5 = (text: string) => parseText(text, { format: 'plaintext', extractorVersion: 5 }).chapters.length;
    const count4 = (text: string) => parseText(text, { format: 'plaintext', extractorVersion: 4 }).chapters.length;
    for (let seed = 1; seed <= seeds; seed++) {
      const next = rng(seed);
      const parts = 2 + Math.floor(next() * 3);
      const count = 4 + Math.floor(next() * 5);
      const text = Array.from({ length: parts }, (_, p) =>
        `Part ${p + 1}\n\n` +
        Array.from({ length: count }, (_, i) => {
          const m = Math.floor(next() * 4);
          return chapter(i + 1, 10 + Math.floor(next() * 10), sections(m, () => 20 + Math.floor(next() * 60), `P${p}c${i}s`));
        }).join('\n\n'),
      ).join('\n\n');
      const out = normalizePdfText(text);
      const lines = chapterLines(out);
      expect(lines.length).toBeLessThanOrEqual(parts * count);
      expect(Math.abs(count5(out) - parts * count)).toBeLessThanOrEqual(Math.abs(count4(text) - parts * count));
      if (lines.length === parts * count) all++;
    }
    expect(all).toBeGreaterThanOrEqual(5);
  });

  it('keeps the opener run when a stray numeral and numbered sections of the last chapter both occur', () => {
    const text = Array.from({ length: 12 }, (_, i) => i + 1)
      .map((n) => {
        const stray = n === 7 ? `\n\n9\nThe house had its rules, and this was one.\n\n${para('Rule', 6)}` : '';
        const secs = n === 12 ? sections(3, (k) => 150 + 20 * k, 'Last') : '';
        return `${chapter(n, 40 + 10 * (n % 4), secs)}${stray}`;
      })
      .join('\n\n');
    expectRuns(normalizePdfText(text), [12]);
  });

  it('keeps the opener run when numbered notes follow the last chapter', () => {
    const chapters = Array.from({ length: 12 }, (_, i) => chapter(i + 1, 40 + 10 * (i % 4))).join('\n\n');
    const stray = `\n\n9\nThe house had its rules, and this was one.\n\n${para('Rule', 6)}`;
    const text = chapters.replace(/(7\n\nIntro[^\n]*)/, `$1${stray}`) + `\n\nNotes\n\n${sections(3, (k) => 40 + 9 * k, 'Note')}`;
    const out = normalizePdfText(text);
    /* the 12 openers all come first, in order; the notes, if read as a run, come after them */
    expect(chapterLines(out).slice(0, 12)).toEqual(Array.from({ length: 12 }, (_, i) => `Chapter ${i + 1}`));
    expect(out.match(/Chapter \d+\n\nIntro sentence 0/g)).toHaveLength(12);
  });

  /* PR #6061 review pass 5: a short book whose last chapter holds as many long numbered
     sections as the book has chapters. Its sections are never the book's chapters: read as a
     second run they would give 2n chapters, further from the truth than the single chapter
     today's import finds. */
  it.each([
    [3, 3],
    [4, 4],
    [4, 5],
    [5, 5],
  ])('keeps the chapters when the last holds %i long sections after a short opening, in a book of %i', (sectionCount, count) => {
    const text = Array.from({ length: count }, (_, i) =>
      i < count - 1 ? chapter(i + 1, 100) : chapter(i + 1, 10, sections(sectionCount, () => 80, 'Sec')),
    ).join('\n\n');
    expectRuns(normalizePdfText(text), [count]);
  });

  it.each([45, 70, 90])(
    'rewrites a part of 9 chapters, under a Part Two divider, after a part of 7 whose last chapter is %i sentences',
    (last) => {
      const first = Array.from({ length: 7 }, (_, i) => chapter(i + 1, i === 6 ? last : 45 + 6 * i)).join('\n\n');
      const second = Array.from({ length: 9 }, (_, i) => chapter(i + 1, 50 + Math.round(1.5 * ((i * 11) % 29)))).join('\n\n');
      expectRuns(normalizePdfText(`${first}\n\nPart Two\n\n${second}`), [7, 9]);
    },
  );

  /* A last chapter shorter than half a typical one, with a run of 9 starting right after it,
     is indistinguishable from a short opening followed by numbered sections (the shape the
     3/3, 4/4 and 5/5 cases above pin). The owner's bar prefers the under-split, which is never
     worse than today's single chapter, over reading a last chapter's sections as chapters. */
  it('leaves a part of 9 as bare numerals when it starts right after a part of 7 whose last chapter is 22 sentences, even under a divider', () => {
    const first = Array.from({ length: 7 }, (_, i) => chapter(i + 1, i === 6 ? 22 : 45 + 6 * i)).join('\n\n');
    const second = Array.from({ length: 9 }, (_, i) => chapter(i + 1, 50 + Math.round(1.5 * ((i * 11) % 29)))).join('\n\n');
    expectRuns(normalizePdfText(`${first}\n\nPart Two\n\n${second}`), [7]);
  });

  /* PR #6061 review pass 5, round 4: numbered notes after the last chapter. As many notes as
     the book has chapters, read as a second run, double the count: further from the truth than
     the single chapter today's import finds (seed 21 of the notes family: 10 chapters, 10
     notes, 22 chapters). The notes are a trailing run as long as the chapters, so they are
     left as bare numerals. */
  it.each([
    [7, 7],
    [10, 10],
    [8, 12],
  ])('keeps only the chapters when %i chapters are followed by %i numbered notes', (count, notes) => {
    const chapters = Array.from({ length: count }, (_, i) => chapter(i + 1, 70 + 20 * (i % 5))).join('\n\n');
    const text = `${chapters}\n\nNotes\n\n${sections(notes, (k) => 40 + 11 * (k % 7), 'Note')}`;
    expectRuns(normalizePdfText(text), [count]);
  });

  /* Fewer notes than chapters are left as bare numerals too: a trailing run is a second run
     only under a divider, because one notes run could be kept (n + m chapters, against 1 for
     the unrewritten import) but several could not (fix round 5: notes per chapter, notes and an
     appendix), and whichever of two untitled runs is the wrong one, rewriting both is further
     from the truth than today's import in one of the readings. */
  it('keeps only the chapters when fewer notes than chapters follow them', () => {
    const chapters = Array.from({ length: 10 }, (_, i) => chapter(i + 1, 70 + 20 * (i % 5))).join('\n\n');
    expectRuns(normalizePdfText(`${chapters}\n\nNotes\n\n${sections(4, (k) => 40 + 11 * k, 'Note')}`), [10]);
  });

  /* Untitled parts of one size cannot be told from notes either: only the first is read. */
  it('reads only the first of two untitled equal parts, and both under a Part divider', () => {
    const part = () => Array.from({ length: 6 }, (_, i) => chapter(i + 1, 60 + 25 * (i % 4))).join('\n\n');
    expectRuns(normalizePdfText(`${part()}\n\n${part()}`), [6]);
    expectRuns(normalizePdfText(`${part()}\n\nPART TWO\n\n${part()}`), [6, 6]);
  });

  /* PR #6061 review pass 6, finding 1: back matter of more than one run. The first run bounds
     what follows, not a running sum of what was kept: notes grouped per chapter (a run each,
     restarting at 1), notes and then an appendix, and notes grouped under `Part` headings
     inside the Notes section all gave n + m chapters and more against 1 for today's import. */
  describe('with several back-matter runs after the chapters', () => {
    const chapters = (n: number) => Array.from({ length: n }, (_, i) => chapter(i + 1, 70 + 20 * (i % 5))).join('\n\n');
    const notesRun = (m: number, seed: string) => sections(m, (k) => 40 + 11 * (k % 7), seed);

    it('keeps only the chapters when the notes come in a run per chapter', () => {
      const notes = ['The Long Road', 'The Harbour', 'Winter Wells', 'Iron Gate'].map((h, i) => `${h}\n\n${notesRun(4, `N${i}`)}`);
      expectRuns(normalizePdfText(`${chapters(8)}\n\nNotes\n\n${notes.join('\n\n')}`), [8]);
    });

    it('keeps only the chapters when notes are followed by a numbered appendix', () => {
      expectRuns(normalizePdfText(`${chapters(8)}\n\nNotes\n\n${notesRun(6, 'N')}\n\nAppendix\n\n${notesRun(5, 'A')}`), [8]);
    });

    it('keeps the parts of a titled book, not the notes grouped under Part headings in its Notes section', () => {
      const part = (n: number, name: string) => `${name}\n\n${chapters(n)}`;
      const notes = `Notes\n\nPart One\n\n${notesRun(4, 'NA')}\n\nPart Two\n\n${notesRun(4, 'NB')}`;
      expectRuns(normalizePdfText(`${part(5, 'Part One')}\n\n${part(5, 'Part Two')}\n\n${notes}`), [5, 5]);
    });

    it('keeps only the parts of a titled book when one run of notes follows them', () => {
      const part = (n: number, name: string) => `${name}\n\n${chapters(n)}`;
      expectRuns(normalizePdfText(`${part(3, 'Part One')}\n\n${part(3, 'Part Two')}\n\nNotes\n\n${notesRun(5, 'N')}`), [3, 3]);
    });

    /* the cost: untitled parts of 5, 3 and 6 chapters read as the first part alone (5 of 14) */
    it('reads only the first of three untitled parts', () => {
      expectRuns(normalizePdfText([5, 3, 6].map(chapters).join('\n\n')), [5]);
    });
  });

  /* PR #6061 review pass 6, finding 2: a short book (chapters under 3,000 characters apart) is
     refused as too tight to be chapters, and a last chapter with long numbered sections must
     not then become the book's only run. The run refused stays in force against what lies
     inside it and after it: the book is left as today's import reads it, never further. */
  describe('in a short book', () => {
    const shortChapter = (n: number, secs = '') => chapter(n, 38, secs);
    const countOf = (text: string, v: number) => parseText(text, { format: 'plaintext', extractorVersion: v }).chapters.length;

    it.each([
      [3, 4],
      [3, 5],
      [4, 7],
    ])('leaves %i short chapters alone when the last has %i long sections', (count, secs) => {
      const text = Array.from({ length: count }, (_, i) =>
        i < count - 1 ? shortChapter(i + 1) : chapter(i + 1, 6, sections(secs, () => 65, 'Sec')),
      ).join('\n\n');
      expect(normalizePdfText(text)).toBe(text);
    });

    it('leaves short chapters alone when a middle chapter has long sections', () => {
      const text = Array.from({ length: 6 }, (_, i) =>
        i === 2 ? chapter(i + 1, 6, sections(9, (k) => 50 + ((k * 13) % 40), 'Sec')) : shortChapter(i + 1),
      ).join('\n\n');
      expect(normalizePdfText(text)).toBe(text);
    });

    it('leaves short chapters alone when as many long notes follow them', () => {
      const text = `${Array.from({ length: 4 }, (_, i) => shortChapter(i + 1)).join('\n\n')}\n\nNotes\n\n${sections(7, () => 90, 'Note')}`;
      expect(normalizePdfText(text)).toBe(text);
    });

    /* a Part divider lifts it: a titled second part right after short chapters is not their sections */
    it('still reads a part under a Part divider that opens right after short chapters', () => {
      const first = Array.from({ length: 4 }, (_, i) => chapter(i + 1, i === 3 ? 25 : 38)).join('\n\n');
      const second = Array.from({ length: 4 }, (_, i) => chapter(i + 1, 100)).join('\n\n');
      expectRuns(normalizePdfText(`Part One\n\n${first}\n\nPart Two\n\n${second}`), [4]);
      const bare = `${first}\n\n${second}`;
      expect(normalizePdfText(bare)).toBe(bare);
    });

    it('is never further from the truth than today, over 100 seeded books', () => {
      for (let seed = 1; seed <= 100; seed++) {
        const next = rng(seed);
        const n = 3 + Math.floor(next() * 6);
        const k = 2 + Math.floor(next() * (2 * n + 1));
        const long = (j: number) => 50 + ((j * 7 + seed) % 70);
        const text = Array.from({ length: n }, (_, i) =>
          i < n - 1 ? chapter(i + 1, 30 + Math.floor(next() * 15)) : chapter(i + 1, 3 + Math.floor(next() * 18), sections(k, long, 'Sec')),
        ).join('\n\n');
        expect(Math.abs(countOf(normalizePdfText(text), 5) - n)).toBeLessThanOrEqual(Math.abs(countOf(text, 4) - n));
      }
    });
  });

  /* A last chapter's long sections inside a book whose chapters clear the 3,000-character bar
     are the sections of that chapter, in a book of titled parts too: the second part, under its
     Part divider, is kept as a part and its last chapter's sections are not read as a third run.
     This pins the divider exemption of the first-run rule (red with it off); the "starts right
     after" clause of isSectionsOf is pinned by the 7 + 9 case above (22-sentence last chapter),
     and by the short-book cases below. */
  it('keeps both titled parts when the last chapter of the second has numbered sections', () => {
    const part = (name: string, last: boolean) =>
      `${name}\n\n${Array.from({ length: 3 }, (_, i) =>
        last && i === 2 ? chapter(i + 1, 10, sections(5, () => 80, 'Sec')) : chapter(i + 1, 100),
      ).join('\n\n')}`;
    expectRuns(normalizePdfText(`${part('Part One', false)}\n\n${part('Part Two', true)}`), [3, 3]);
  });

  /* The divider counts only within two lines above the 1: `Part Two` and a subtitle line, but
     not a subtitle and a third line. */
  it('reads a Part divider two lines above the 1, and not three', () => {
    const part = (head: string) => `${head}\n\n${Array.from({ length: 4 }, (_, i) => chapter(i + 1, 100)).join('\n\n')}`;
    expectRuns(normalizePdfText(`${part('Chapters')}\n\nPart Two\nThe Return\n\n${part('').trimStart()}`), [4, 4]);
    expectRuns(normalizePdfText(`${part('Chapters')}\n\nPart Two\nThe Return\nA third line\n\n${part('').trimStart()}`), [4]);
  });

  /* PR #6061 review pass 6, finding 5: an introduction with numbered sections of its own, then
     the chapters. The sections are the first run and the chapters a restart at 1 with nothing
     above it, so only the sections are read (Chapter 1 to 3 for the introduction's sections):
     the wrong labels, though not further from the truth than today's single chapter. */
  it('reads the numbered sections of an introduction, not the chapters after it', () => {
    const intro = `Introduction\n\n${para('Pre', 10)}\n\n${sections(3, () => 60, 'IntroSec')}`;
    const chapters = Array.from({ length: 10 }, (_, i) => chapter(i + 1, 100)).join('\n\n');
    const text = `${intro}\n\n${chapters}`;
    const out = normalizePdfText(text);
    expect(chapterLines(out)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3']);
    const count = (t: string, v: number) => parseText(t, { format: 'plaintext', extractorVersion: v }).chapters.length;
    expect(Math.abs(count(out, 5) - 11)).toBeLessThanOrEqual(Math.abs(count(text, 4) - 11));
  });

  /* PR #6061 review pass 5, round 4: an essay or a recipe book of numbered points, each a page
     or so long, has no chapters at all (today's import: 1). Points that stay under about a page
     of text (3,000 characters apart) read as list items, not chapters, whatever their number
     (seed 16 of the numbered-list family: 10 points, 10 chapters). These four are all refused by
     the 3,000-character bar (their median gap is about 2,400 characters), not by the near-constant
     spacing rule: that rule is pinned by the pass 9 cases at the end of this file, whose points
     clear the bar. */
  it.each([3, 6, 10, 12])('leaves %i numbered points of 34 to 40 sentences alone', (count) => {
    const points = Array.from({ length: count }, (_, k) => `${k + 1}\n${para(`Point${k}`, 34 + ((k * 5) % 7))}`);
    const text = `${para('Preface', 20)}\n\n${points.join('\n\n')}`;
    expect(normalizePdfText(text)).toBe(text);
  });

  /* PR #6061 review pass 7, finding 1: the first run read on into the back matter, and a Notes
     heading the list did not name let the notes under Part headings pass as parts. A back-matter
     heading ends the run before it, and is recognised by the shape of a short title line. */
  describe('with a back-matter heading (pass 7)', () => {
    const chapters = (n: number) => Array.from({ length: n }, (_, i) => chapter(i + 1, 70 + 20 * (i % 5))).join('\n\n');
    const notesRun = (m: number, seed: string) => sections(m, (k) => 40 + 11 * (k % 7), seed);
    const part = (n: number, name: string) => `${name}\n\n${chapters(n)}`;
    const HEADINGS = [
      'Notes',
      'Explanatory Notes',
      'Source Notes',
      'Chapter Notes',
      "Translator's Notes",
      'A Note on Sources',
      'Sources',
      'Endnotes',
      'End Notes',
      'End Note',
      'Footnotes',
      'References',
      'Bibliography',
      'Glossary',
      'Appendix',
      'Appendices',
      'Afterword',
      /* pass 8, finding 2: sentence case and lower-case continuation words are headings too
         (the notes of academic books), as they were before the capital-letter rule */
      'Explanatory notes',
      'A note on sources',
      "Translator's notes",
      'Notes and references',
      'Notes on sources',
      'Notes on the text',
      'Notes and further reading',
      'Appendix: tables',
      'Notes or Sources',
    ];

    it.each(HEADINGS)('keeps the parts of a titled book, not the notes grouped under Part headings in its "%s" section', (heading) => {
      const notes = `${heading}\n\nPart One\n\n${notesRun(4, 'NA')}\n\nPart Two\n\n${notesRun(4, 'NB')}`;
      expectRuns(normalizePdfText(`${part(5, 'Part One')}\n\n${part(5, 'Part Two')}\n\n${notes}`), [5, 5]);
    });

    /* groups of 6 notes after parts of 3 chapters: the first run used to go on from Part One's 3
       into the notes' 4, 5, 6, and Part Two's run, inside it, was never taken (truth 6, v4 4, 9) */
    it.each(HEADINGS)('stops the first run at "%s", though more notes follow than the first part has chapters', (heading) => {
      const notes = `${heading}\n\nPart One\n\n${notesRun(6, 'NA')}\n\nPart Two\n\n${notesRun(6, 'NB')}`;
      expectRuns(normalizePdfText(`${part(3, 'Part One')}\n\n${part(3, 'Part Two')}\n\n${notes}`), [3, 3]);
    });

    it.each(HEADINGS)('stops the chapters at "%s" when its notes come in groups of 8 and 5 after 4 chapters', (heading) => {
      const notes = `${heading}\n\nThe Long Road\n\n${notesRun(8, 'NA')}\n\nThe Harbour\n\n${notesRun(5, 'NB')}`;
      expectRuns(normalizePdfText(`${chapters(4)}\n\n${notes}`), [4]);
    });

    /* a heading before the first member is front matter: it cuts nothing */
    it('reads the parts of a titled book that has a Glossary before the first part', () => {
      const front = `Glossary\n\n${para('Gloss', 8)}`;
      expectRuns(normalizePdfText(`${front}\n\n${part(4, 'Part One')}\n\n${part(4, 'Part Two')}`), [4, 4]);
    });

    /* the heading is a short title line without sentence punctuation: a sentence that happens
       to start or end with a notes or sources word is not one (pass 8: the capital-letter test
       is gone, the punctuation guard stays, and it is what keeps these out) */
    it('does not take a sentence for a heading', () => {
      const prose = [
        'He kept careful notes.',
        'Notes were taken at every stop.',
        'Sources of income were scarce!',
        'notes on the way.',
        'Were the sources said to be shut?',
        'Sources Of The Nile.',
      ];
      const text = Array.from({ length: 7 }, (_, i) => `${chapter(i + 1, 40)}\n\n${prose[i] ?? 'Quiet Water'}\n\n${para('More', 30)}`).join('\n\n');
      expectRuns(normalizePdfText(text), [7]);
    });

    /* a heading after the second chapter leaves two members, which are no run: nothing is read */
    it('reads nothing when a back-matter heading follows only the first two chapters', () => {
      const text = `${chapter(1, 70)}\n\n${chapter(2, 70)}\n\nSources\n\n${para('Mid', 20)}\n\n${[3, 4, 5, 6].map((n) => chapter(n, 70)).join('\n\n')}`;
      expect(normalizePdfText(text)).toBe(text);
    });

    /* a title of notes in a chapter heading is long: past 7 words or 50 characters it is a title, not a heading */
    it.each(['Notes On A Quiet Day By The Sea Wall', 'Notes Concerning Extraordinarily Unforgettable Circumstances'])(
      'does not take the long title line "%s" for a heading',
      (title) => {
        const text = Array.from({ length: 5 }, (_, i) => `${chapter(i + 1, 40)}\n\n${i === 2 ? title : 'Quiet Water'}\n\n${para('More', 30)}`).join('\n\n');
        expectRuns(normalizePdfText(text), [5]);
      },
    );

    /* a running folio is not a short book's chapters, so it blocks nothing: the chapters that
       follow three folio pages are read (the folio run is left out of the refused list) */
    it('reads chapters that follow a short run of page numbers in the front matter', () => {
      const pages = [
        ...[1, 2, 3].map((n) => `${n}\n${para(`Front${n}`, 50).slice(0, 2000)}`),
        ...Array.from({ length: 6 }, (_, i) => [
          `${i + 1}\n${para(`Intro${i}`, 90).slice(0, 3300)}`,
          para(`Mid${i}`, 90).slice(0, 3300),
          para(`End${i}`, 90).slice(0, 3300),
        ]).flat(),
      ];
      const pageStarts: number[] = [];
      let text = '';
      for (const p of pages) {
        pageStarts.push(text.length);
        text += `${p}\n\n`;
      }
      const out = normalizePdfText(text, pageStarts);
      expect(chapterLines(out)).toEqual(Array.from({ length: 6 }, (_, i) => `Chapter ${i + 1}`));
    });
  });

  /* PR #6061 review pass 8, finding 1: an ordinary line in chapter 1 or 2 that reads as a back-matter
     heading (a chapter titled `Field Notes`) cut the chapter run to one or two members, which was
     dropped without a trace; the numbered notes or appendix behind a real heading then became the
     book's only run (truth 4, v4 1, read 8). The fix keeps a cut from handing the book to its back matter. */
  describe('with a back-matter-shaped line in an ordinary chapter (pass 8)', () => {
    const titled = (n: number, title: string, intro: number) => `${n}\n${title}\n${para('Intro', intro)}`;
    const TITLES = ['The Long Road', 'The Harbour', 'Winter Wells', 'Iron Gate'];
    const withTitle = (at: number, title: string) =>
      TITLES.map((t, i) => titled(i + 1, i === at ? title : t, 70 + 20 * i)).join('\n\n');
    const numbered = (m: number, seed: string) => sections(m, (k) => 60 + 9 * (k % 5), seed);
    const four = ['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4'];

    /* the real PDFs: a numbered chapter titled `Field Notes` (chapter 2) or `Love Notes` (chapter 1),
       then an appendix or notes of 7 numbered sections */
    it.each([
      ['Field Notes', 1, 'Appendix'],
      ['Love Notes', 0, 'Notes'],
      ['Grace Notes', 1, 'Appendix'],
      ['A Note from Home', 0, 'Notes'],
      ['Sources', 1, 'Appendix'],
      ['Footnotes', 0, 'Notes'],
      ['NOTES', 1, 'Appendix'],
      ['Notes —', 0, 'Notes'],
    ])('reads the 4 chapters when chapter title "%s" sits at %i, before a "%s" of 7', (title, at, heading) => {
      const text = `${withTitle(at, title)}\n\n${heading}\n\n${numbered(7, 'BM')}`;
      expect(chapterLines(normalizePdfText(text))).toEqual(four);
    });

    /* an opener that stands apart (a blank line after the numeral) keeps its title the same */
    it('reads the 4 chapters when the numeral stands apart from its title "Field Notes"', () => {
      const text = TITLES.map((t, i) => `${i + 1}\n\n${i === 1 ? 'Field Notes' : t}\n\n${para('Intro', 70 + 20 * i)}`).join('\n\n');
      expect(chapterLines(normalizePdfText(`${text}\n\nAppendix\n\n${numbered(7, 'BM')}`))).toEqual(four);
    });

    /* the same line inside a chapter's body, not its title: the chapter run is cut to two members
       and dropped, and the appendix behind the real heading must not stand in for it */
    it.each(['Field Notes', 'Sources', 'NOTES'])('reads nothing when "%s" stands in chapter 2 and 7 numbered notes follow', (line) => {
      const body = [
        chapter(1, 70),
        `${chapter(2, 70)}\n\n${line}\n\n${para('Mid', 20)}`,
        chapter(3, 70),
        chapter(4, 70),
      ].join('\n\n');
      const text = `${body}\n\nAppendix\n\n${numbered(7, 'BM')}`;
      expect(normalizePdfText(text)).toBe(text);
    });

    /* chapter 1's own numbered sections open before the line in chapter 2's body: they are no more
       the book's chapters than the notes behind a real heading are (truth 3, v4 1, read 6 or 7) */
    it('reads nothing when "Field Notes" stands in chapter 2 and chapter 1 carries three numbered sections', () => {
      const text = [
        chapter(1, 70, sections(3, () => 60, 'Sec')),
        `${chapter(2, 70)}\n\nField Notes\n\n${para('Mid', 20)}`,
        chapter(3, 70),
      ].join('\n\n');
      expect(normalizePdfText(text)).toBe(text);
    });

    it('reads nothing when "Field Notes" stands in chapter 1 and the book has only numbered notes after it', () => {
      const text = `${chapter(1, 70)}\n\nField Notes\n\n${para('Mid', 20)}\n\n${[2, 3, 4].map((n) => chapter(n, 70)).join('\n\n')}\n\nNotes\n\n${numbered(8, 'BM')}`;
      expect(normalizePdfText(text)).toBe(text);
    });
  });

  /* PR #6061 review pass 9, finding 1: a running folio drawn first on a page (pdf-parse emits
     `...\n\n16\nNotes`) is a numeral candidate, so the `Notes` heading under it was taken for a chapter
     title: it cut nothing and the chapters read on into the notes (truth 4, v4 1, read 8). Only a numeral
     of the run being cut, or of a kept run, makes the line under it a title. */
  describe('with a back-matter heading under a running folio (pass 9)', () => {
    const chapters = (n: number) => Array.from({ length: n }, (_, i) => chapter(i + 1, 70 + 20 * (i % 5))).join('\n\n');
    const notesRun = (m: number, seed: string) => sections(m, (k) => 40 + 11 * (k % 7), seed);

    it.each(['Notes', 'Appendix', 'Explanatory notes'])('stops 4 chapters at "%s" under a folio, with notes in groups of 8 and 5', (heading) => {
      const notes = `16\n${heading}\n\nThe Long Road\n\n${notesRun(8, 'NA')}\n\nThe Harbour\n\n${notesRun(5, 'NB')}`;
      expectRuns(normalizePdfText(`${chapters(4)}\n\n${notes}`), [4]);
    });

    it('keeps the parts of a titled book, not the notes under Part headings behind a folio and "Notes"', () => {
      const part = (n: number, name: string) => `${name}\n\n${chapters(n)}`;
      const notes = `16\nNotes\n\nPart One\n\n${notesRun(6, 'NA')}\n\nPart Two\n\n${notesRun(6, 'NB')}`;
      expectRuns(normalizePdfText(`${part(3, 'Part One')}\n\n${part(3, 'Part Two')}\n\n${notes}`), [3, 3]);
    });
  });

  /* PR #6061 review pass 9, finding 2: a heading cut a near-constant run short and the cut run was
     no longer tested for near-constant spacing, so numbered points with a notes-shaped line inside one
     of them were rewritten as 3 to 7 chapters (truth 1, v4 1). The whole run stays refused. */
  describe('with numbered points that a notes-shaped line cuts (pass 9)', () => {
    /* points of 50 to 52 sentences: clear the 3,000-character bar, so only the spacing rule can refuse them */
    const points = (count: number, at: number, line: string) =>
      Array.from({ length: count }, (_, k) => {
        const body = para(`Point${k}`, 50 + (k % 3));
        return `${k + 1}\n\n${k === at ? `${para(`Pre${k}`, 20)}\n\n${line}\n\n${body}` : body}`;
      }).join('\n\n');

    it.each([8, 10, 12, 14])('leaves %i numbered points alone, with no heading-shaped line', (count) => {
      const text = `${para('Preface', 20)}\n\n${points(count, -1, '')}`;
      expect(normalizePdfText(text)).toBe(text);
    });

    it.each([
      ['Notes', 2, 8],
      ['Notes', 4, 10],
      ['Notes on serving', 3, 12],
      ['Sources and further reading', 6, 14],
      ['notes from the kitchen', 4, 9],
    ])('leaves numbered points alone when "%s" stands inside the point at index %i of %i', (line, at, count) => {
      const text = `${para('Preface', 20)}\n\n${points(count, at, line)}`;
      expect(normalizePdfText(text)).toBe(text);
    });
  });

  /* PR #6061 review pass 10, finding 1: the cut run was tested for the median-gap bar on its own, and
     the early points are the long ones, so numbered points under a page apart on the whole, with a
     notes-shaped line in point 4, were rewritten as 4 chapters (truth 1, v4 1). The uncut run is
     tested too: too tight uncut, a cut leaves it unread. */
  describe('with short numbered points that a notes-shaped line cuts (pass 10)', () => {
    /* the first 4 points run about 3,600 characters each, the last 6 about 1,600: the points before the
       line clear the 3,000-character bar alone, the whole run does not, and its spacing is not near-constant */
    const LENS = [56, 58, 52, 54, 24, 26, 22, 25, 23, 27];
    const points = (line: string | null, at = 3) =>
      LENS.map((n, k) =>
        line && k === at
          ? `${k + 1}\n\n${para(`Pa${k}`, n >> 1)}\n\n${line}\n\n${para(`Pb${k}`, n - (n >> 1))}`
          : `${k + 1}\n\n${para(`P${k}`, n)}`,
      ).join('\n\n');

    it('leaves the points alone with no heading-shaped line', () => {
      const text = `${para('Preface', 20)}\n\n${points(null)}`;
      expect(normalizePdfText(text)).toBe(text);
    });

    it.each([
      ['Notes', 3],
      ['Notes', 2],
      ['Sources and further reading', 3],
      ['Sources and further reading', 6],
      ['notes from the kitchen', 4],
    ])('leaves the points alone when "%s" stands inside the point at index %i', (line, at) => {
      const text = `${para('Preface', 20)}\n\n${points(line, at)}`;
      expect(normalizePdfText(text)).toBe(text);
    });
  });

  /* PR #6061 review pass 10, minor 3 (owner decision): a heading-shaped line under the numeral of any run
     is that numeral's title, not back matter: a chapter's own numbered section titled `Sources` or
     `Notes` sits under a section numeral, which is a member of the sections run and no member of the
     chapter run, and must not cut the chapters short. */
  describe('with a heading-shaped title under a section numeral (pass 10)', () => {
    const secs = (n: number, title: string | null) =>
      Array.from({ length: 3 }, (_, k) => `${k + 1}\n${k === 1 && title ? `${title}\n\n` : ''}${para(`S${n}${k}`, 40)}`).join('\n\n');

    it.each(['Sources', 'Notes', 'Glossary'])('reads the 4 chapters when a section of chapter 2 is titled "%s"', (title) => {
      const text = [chapter(1, 70), chapter(2, 70, secs(2, title)), chapter(3, 85), chapter(4, 100)].join('\n\n');
      expectRuns(normalizePdfText(text), [4]);
    });
  });

  /* PR #6061 review pass 10, minor 1: two branches no test pinned. */
  describe('with the exemptions of the cut and of the kept runs (pass 10)', () => {
    const titled = (n: number, title: string, intro: number) => `${n}\n${title}\n${para('Intro', intro)}`;

    /* a heading-shaped chapter title in the first part is no back matter that stands between the parts:
       Part Two, under its divider, is still read (afterBackMatter exempts a heading under a kept numeral) */
    it('keeps Part Two when a chapter of Part One is titled "Field Notes"', () => {
      const one = ['The Long Road', 'Field Notes', 'Winter Wells', 'Iron Gate'].map((t, i) => titled(i + 1, t, 70 + 20 * i)).join('\n\n');
      const two = [1, 2, 3, 4].map((n) => chapter(n, 70 + 20 * n)).join('\n\n');
      expect(chapterLines(normalizePdfText(`Part One\n\n${one}\n\nPart Two\n\n${two}`))).toEqual(
        [1, 2, 3, 4, 1, 2, 3, 4].map((n) => `Chapter ${n}`),
      );
    });

    /* 8 chapters of near-equal length would be refused as numbered paragraphs, but each holds 3 tighter
       sections (chapters of a similar length): a notes-shaped line in chapter 5 cuts the run to its first
       5 chapters, which are read, and the whole run is not refused as uniform (the sections exception) */
    it.each([4, 5, 6])('reads the chapters before a "Notes" line in chapter %i of 8 near-equal chapters with sections', (inChapter) => {
      const secs = (n: number) => sections(3, () => 12, `s${n}`);
      const text = Array.from({ length: 8 }, (_, i) => {
        const body = chapter(i + 1, 70, secs(i));
        return i + 1 === inChapter ? `${body}\n\nNotes\n\n${para('Mid', 10)}` : body;
      }).join('\n\n');
      expect(chapterLines(normalizePdfText(text))).toEqual(Array.from({ length: inChapter }, (_, i) => `Chapter ${i + 1}`));
    });
  });

  /* PR #6061 review pass 11, finding 1: the last chapter holds more numbered sections than the book has
     chapters, and numbered notes follow behind a `Notes` heading. `lastRestart` was the last 1 anywhere
     in the text, the first note, so sections n + 1 to k joined the chapter run and the book read k
     chapters (truth 4, v4 1, read 9). Only a restart before the first back-matter heading counts. */
  describe('with a last chapter whose sections outnumber the chapters, then notes (pass 11)', () => {
    const body = (title: string | null) => {
      const secs = Array.from({ length: 9 }, (_, k) => `${k + 1}\n${k === 1 && title ? `${title}\n` : ''}\n${para(`S${k}`, 30 + 7 * (k % 5))}`).join('\n\n');
      return [chapter(1, 70), chapter(2, 85), chapter(3, 100), chapter(4, 90, secs)].join('\n\n');
    };
    const notes = `Notes\n\n${sections(6, (k) => 20 + 9 * (k % 4), 'Nt')}`;

    it('reads 4 chapters when no section is titled', () => {
      expectRuns(normalizePdfText(`${body(null)}\n\n${notes}`), [4]);
    });

    it.each(['Sources', 'Notes', 'Glossary', 'Field Notes', 'Bibliography', 'Appendix'])(
      'reads 4 chapters when a section is titled "%s"',
      (title) => {
        expectRuns(normalizePdfText(`${body(title)}\n\n${notes}`), [4]);
      },
    );
  });

  /* PR #6061 review pass 11, finding 2: chapters followed by a `Notes` heading and short notes grouped per
     chapter. The chapter run reads on into the first group past the heading, the heading cuts it back
     to the 4 chapters, and the uncut run's median gap (set by the short notes) tripped the whole-run
     tight refusal: the 4 chapters read as 1 (truth 4, v4 1). */
  describe('with short notes grouped per chapter behind a heading (pass 11)', () => {
    const chapters = [1, 2, 3, 4].map((n) => chapter(n, 70 + 15 * n)).join('\n\n');
    const group = (m: number, seed: string) => sections(m, () => 4, seed);

    it.each([
      [[14, 5]],
      [[12, 9, 4, 6]],
      [[8, 5]],
      [[8, 5, 4, 6]],
    ])('reads the 4 chapters when the notes come in groups of %j', (groups) => {
      const notes = groups.map((m, g) => group(m, `G${g}x`)).join('\n\n');
      expectRuns(normalizePdfText(`${chapters}\n\nNotes\n\n${notes}`), [4]);
    });

    /* each group has exactly one note more than the last numeral the run has reached and the next group
       restarts at 1, so the chapter run reads on through one note of each group (the restart after it
       lets it): the uncut run is made mostly of short gaps, and the restart behind the heading lifts the
       tight refusal (the V2 exemption: a later numbered run, not chapters, lies past the heading) */
    it('reads 3 chapters when the notes come in groups of 4, 5, 6, 7, 8 and 9', () => {
      const three = [1, 2, 3].map((n) => chapter(n, 70 + 15 * n)).join('\n\n');
      const notes = [4, 5, 6, 7, 8, 9].map((m, g) => group(m, `R${g}x`)).join('\n\n');
      expectRuns(normalizePdfText(`${three}\n\nNotes\n\n${notes}`), [3]);
    });

    /* pass 13, 2: the last 1 between the heading and the run's next member is the one the count starts
       from (the groups 1-2 and 1-4 before the right one count 1, 2, 1, 2, 3, 4: a first 1 would not do) */
    it('reads 3 chapters when the notes come in groups of 2, 4, 5, 6, 7, 8, 9 and 10', () => {
      const three = [1, 2, 3].map((n) => chapter(n, 70 + 15 * n)).join('\n\n');
      const notes = [2, 4, 5, 6, 7, 8, 9, 10].map((m, g) => group(m, `R${g}x`)).join('\n\n');
      expectRuns(normalizePdfText(`${three}\n\nNotes\n\n${notes}`), [3]);
    });

    it('reads the 4 chapters when each group sits under its chapter title', () => {
      const notes = ['The Long Road', 'The Harbour', 'Winter Wells', 'Iron Gate']
        .map((t, g) => `${t}\n\n${group(g === 0 ? 9 : 4, `T${g}x`)}`)
        .join('\n\n');
      expectRuns(normalizePdfText(`${chapters}\n\nNotes\n\n${notes}`), [4]);
    });
  });

  /* PR #6061 review pass 12, finding 1: a heading-shaped line inside one of a book's numbered points,
     followed by a short numbered list that ends before the next point, lifted the whole-run tight
     refusal (any 1 after the heading did), and the points read as 5 to 8 chapters (truth 1, v4 1). A
     restart lifts it only when the numerals from it count on up to the run's next member. */
  describe('with numbered points, a heading-shaped line and a short numbered list under it (pass 12)', () => {
    /* point lengths in sentences, the point holding the line (1-based) and the items of the list under it */
    const CASES: [number[], number, number][] = [
      [[58, 46, 41, 35, 40, 47, 34, 41, 54, 34, 40, 40, 31], 4, 3],
      [[51, 31, 56, 39, 50, 42, 42, 31, 60], 7, 2],
    ];
    const list = (count: number) => Array.from({ length: count }, (_, q) => `${q + 1}\n${para(`Item${q}`, 2)}`).join('\n\n');
    const points = (lens: number[], at: number, tail: string) =>
      lens.map((n, k) => `${k + 1}\n${para(`Point${k}`, n)}${k + 1 === at && tail ? `\n\n${tail}` : ''}`).join('\n\n');

    it.each(CASES)('leaves the points alone with no heading-shaped line (%j)', (lens, at, items) => {
      const text = `${para('Preface', 20)}\n\n${points(lens, at, list(items))}`;
      expect(normalizePdfText(text)).toBe(text);
    });

    it.each(CASES)('leaves the points alone when "Notes" and a list stand inside case %#', (lens, at, items) => {
      const text = `${para('Preface', 20)}\n\n${points(lens, at, `Notes\n\n${list(items)}`)}`;
      expect(normalizePdfText(text)).toBe(text);
    });

    /* the same line followed by numbered notes at the end of the book, as many as the point after the line
       is numbered less one: a 1 past the next point is not a restart between the heading and that point */
    it.each(CASES)('leaves the points alone when numbered notes close the book (case %#)', (lens, at) => {
      const text = `${para('Preface', 20)}\n\n${points(lens, at, 'Notes')}\n\n${list(at)}`;
      expect(normalizePdfText(text)).toBe(text);
    });
  });

  /* PR #6061 review pass 12, 3 (V1'): a back-matter-shaped line before chapter 1 (a note on sources, a
     contents line) is no first back-matter heading: it must not turn the later-restart rule off. */
  describe('with a back-matter-shaped line before the first chapter (pass 12)', () => {
    const secs = (n: number) => sections(3, () => 14, `s${n}`);
    const chapters = [chapter(1, 70), chapter(2, 85), chapter(3, 100, secs(3)), chapter(4, 90), chapter(5, 80, secs(5))].join('\n\n');

    it('reads the 5 chapters with no front line', () => {
      expectRuns(normalizePdfText(chapters), [5]);
    });

    it.each(['A note on sources', 'Notes 245', "Translator's Notes", 'Glossary'])(
      'reads the 5 chapters when "%s" stands before chapter 1',
      (line) => {
        expectRuns(normalizePdfText(`${line}\n\n${para('Front', 12)}\n\n${chapters}`), [5]);
      },
    );
  });

  /* PR #6061 review pass 12, minor 1: a chapter titled "Field Notes" is a title, not the first back-matter
     heading, or the restarts of later chapters' sections stop counting. */
  describe('with a chapter titled like back matter, then sectioned chapters (pass 12)', () => {
    const secs = (n: number) => sections(3, () => 14, `s${n}`);
    it.each([1, 2])('reads the 5 chapters when chapter %i is titled "Field Notes"', (at) => {
      const title = (n: number, intro: number, secs = '') =>
        n === at ? `${n}\nField Notes\n${para('Intro', intro)}${secs ? `\n\n${secs}` : ''}` : chapter(n, intro, secs);
      const text = [title(1, 70), title(2, 85), title(3, 100, secs(3)), title(4, 90), title(5, 80, secs(5))].join('\n\n');
      expect(chapterLines(normalizePdfText(text))).toEqual([1, 2, 3, 4, 5].map((n) => `Chapter ${n}`));
    });
  });
  /* PR #6061 review pass 13, 1 (V1''): a back-matter heading before chapter 1's numeral counts as the
     first one when the next non-blank line under it is a numeral 1 (a heading in front of numbered
     notes), so a book of word-titled chapters followed by `Notes` and notes numbered from 1 in each
     chapter's group is no longer read as chapters (9cbb008e rewrote part of the groups). */
  describe('with word-titled chapters and notes numbered per chapter behind a heading (pass 13)', () => {
    const TITLES = ['The Long Road', 'The Harbour', 'Winter Wells'];
    const numbered = (count: number, tag: string) =>
      Array.from({ length: count }, (_, q) => `${q + 1}\n${para(`${tag}${q}`, 20 + ((q * 37) % 130))}`).join('\n\n');
    const chapters = [157, 157, 167].map((n, i) => `${TITLES[i]}\n${para(`W${i}`, n)}`).join('\n\n');
    const notes = [3, 8, 12].map((m, g) => numbered(m, `G${g}x`)).join('\n\n');

    it('leaves the text alone when each chapter has a group of notes behind "Notes"', () => {
      const text = `${chapters}\n\nNotes\n\n${notes}`;
      expect(normalizePdfText(text)).toBe(text);
    });
  });

  /* PR #6061 review pass 13, known limits 5 and 6 (accepted by the owner 2026-12-20; the redesign is
     #6074). These pin what the reader does TODAY, a wrong reading of numbered points (truth: one
     chapter, v4 reads 1). They are no wish for the behaviour: when #6074 lands they flip to leaving the
     text alone. */
  describe('with numbered points that hold numbered lists (known limits 5 and 6, #6074)', () => {
    const list = (count: number, tag: string) =>
      Array.from({ length: count }, (_, q) => `${q + 1}\n${para(`${tag}${q}`, 2)}`).join('\n\n');

    /* limit 6: point 3 holds a list of exactly 3 items, so point 4 reads as the list's fourth item; no
       heading is needed. With a list of 4 items the same book is left alone. */
    const lens6 = [43, 55, 46, 45, 32, 39, 54, 50];
    const book6 = (items: number) =>
      `${para('Preface', 20)}\n\n${lens6.map((n, k) => `${k + 1}\n${para(`Point${k}`, n)}${k === 2 ? `\n\n${list(items, 'It')}` : ''}`).join('\n\n')}`;

    it('(limit 6) leaves the points alone when the list under point 3 has 4 items', () => {
      expect(normalizePdfText(book6(4))).toBe(book6(4));
    });

    it('(limit 6) reads points as chapters when the list under point 3 has exactly 3 items', () => {
      expect(chapterLines(normalizePdfText(book6(3))).length).toBeGreaterThan(1);
    });

    /* limit 5: other points hold lists too, so the restarts after the line stop counting (round 10's
       freeze at the first heading-shaped line), and the points before it read as chapters. */
    const lens5 = [39, 42, 53, 38, 50, 33, 44, 45];
    const lists5 = [3, 6, 0, 3, 4, 6, 0, 4];
    const book5 = (line: boolean) =>
      `${para('Preface', 20)}\n\n${lens5
        .map(
          (n, k) =>
            `${k + 1}\n${para(`Point${k}`, n)}${lists5[k] ? `\n\n${k === 3 && line ? 'Notes on serving\n\n' : ''}${list(lists5[k], `L${k}x`)}` : ''}`,
        )
        .join('\n\n')}`;

    it('(limit 5) leaves the points alone with no heading-shaped line', () => {
      expect(normalizePdfText(book5(false))).toBe(book5(false));
    });

    it('(limit 5) reads points as chapters when a heading-shaped line stands above a list in point 4', () => {
      expect(chapterLines(normalizePdfText(book5(true))).length).toBeGreaterThan(1);
    });
  });
});

/* #6063: `N. Title` heading runs, with no blank line around the heading, and a contents list. */
describe('normalizePdfText with "N. Title" heading runs (#6063)', () => {
  const titles = ['Salt Road', 'Lamp Keepers', 'Winter Grain', 'Low Tide', 'Open Gate'];
  const chapterBody = (n: number) => `${para(`Part ${n} a`, 20)}\n${para(`Part ${n} b`, 20)}`;
  const headings = (n: number) => titles.slice(0, n).map((t, i) => `${i + 1}. ${t}`);
  const run = (n: number) => headings(n).map((h, i) => `${h}\n${chapterBody(i + 1)}`).join('\n');

  it('(a) rewrites a run with no blank lines around the headings', () => {
    const out = normalizePdfText(`Intro text.\n${run(5)}`);
    expect(out).toContain('\n\nChapter 3: Winter Grain\n\n');
    const chapters = parseText(out, { format: 'plaintext', extractorVersion: 6 }).chapters;
    expect(chapters).toHaveLength(6);
    expect(chapters.map((c) => c.title).filter((t) => titles.some((x) => t.includes(x)))).toHaveLength(5);
  });

  it('(b) a contents list followed by the same headings in the body adds no chapters', () => {
    const toc = headings(5).join('\n');
    const out = normalizePdfText(`Front matter.\n${toc}\nA short intro.\n${run(5)}`);
    expect(out.match(/^Chapter \d+: /gm)).toHaveLength(5);
    expect(out.startsWith(`Front matter.\n${toc}\nA short intro.\n`)).toBe(true);
  });

  it('(c) leaves a numbered list inside prose and a run of two headings alone', () => {
    const list = `${para('Intro', 6)}\n1. Buy milk\n2. Buy bread\n3. Buy eggs\n${para('After', 6)}`;
    expect(normalizePdfText(list)).toBe(list);
    const two = run(2);
    expect(normalizePdfText(two)).toBe(two);
  });

  it('rewrites only from extractor version 6', () => {
    const text = run(5);
    expect(normalizePdfText(text, undefined, 5)).toBe(text);
    expect(normalizePdfText(text, undefined, 6)).not.toBe(text);
  });

  it('does not take a sentence-like line as a title', () => {
    const text = [1, 2, 3, 4].map((n) => `${n}. Then it ended.\n${chapterBody(n)}`).join('\n');
    expect(normalizePdfText(text)).toBe(text);
  });
});

/* #6063 on top of #6046's final code: a text the bare-numeral pass reads keeps exactly what
   extractor version 5 gives it, even when `N. Title` lines sit inside it. */
describe('normalizePdfText keeps the bare-numeral reading when it applies (#6063)', () => {
  it('a bare-numeral book with numbered-title sections inside a chapter reads the same at 5 and 6', () => {
    const sections = ['1. Salt Road', '2. Lamp Keepers', '3. Winter Grain']
      .map((h) => `${h}\n${para('Section', 20)}\n${para('More', 20)}`)
      .join('\n');
    const text = [1, 2, 3, 4]
      .map((n) => `${n}\n\n${para('Body', 16)}\n\n${n === 2 ? sections : para('More', 16)}\n\n${para('Last', 16)}`)
      .join('\n\n');
    const v5 = normalizePdfText(text, undefined, 5);
    expect(v5).not.toBe(text);
    expect(normalizePdfText(text, undefined, 6)).toBe(v5);
  });
});
