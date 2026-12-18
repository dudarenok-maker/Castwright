import { describe, expect, it } from 'vitest';
import { normalizePdfText } from './pdf.js';
import { parseText } from './text.js';

/* #6046: normalizePdfText rewrites an ascending run of bare-numeral lines to "Chapter N"
   before parseText. It must leave page breaks, running page numbers and prose alone. */

const para = (seed: string, n = 6) =>
  Array.from({ length: n }, (_, i) => `${seed} sentence ${i} carries on with the story at some length here.`).join(' ');

function book(openers: string[]): string {
  return openers.map((o) => `${o}\n\n${para('Body', 12)}\n\n${para('More', 12)}\n\n${para('Last', 12)}`).join('\n\n');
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
    const text = [1, 2, 3].map((n) => `${n}\nThe Title ${n}\n\n${para('Body', 12)}\n\n${para('More', 12)}\n\n${para('Last', 12)}`).join('\n\n');
    expect(normalizePdfText(text)).toContain('Chapter 2\nThe Title 2');
  });

  it('leaves a run that does not start at 1 alone (as running page numbers do not)', () => {
    const text = book(['5', '6', '7']);
    expect(normalizePdfText(text)).toBe(text);
  });

  it('rewrites each run of a book whose numbering restarts at 1', () => {
    const out = normalizePdfText(book(['1', '2', '3', '1', '2', '3']));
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
    const text = [1, 2, 3].map((n) => `${n}\nx\nx\n\n${para('Body', 40)}`).join('\n\n');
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
        return `${n}\n\n${para('Body', 12)}${stray}\n\n${para('More', 8 + 3 * n)}\n\n${para('Last', 12)}`;
      })
      .join('\n\n');
    const out = normalizePdfText(text);
    expect(chapterLines(out)).toEqual(Array.from({ length: 10 }, (_, i) => `Chapter ${i + 1}`));
    expect(parseText(out, { format: 'plaintext', extractorVersion: 5 }).chapters).toHaveLength(10);
  });

  it('keeps the chapter openers, not the numbered sections inside them', () => {
    const section = (n: number) => `${n}\n\n${para('Section', 10)}`;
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
    const lengths = [2700, 2800, 900, 2600, 2900, 1500, 2700, 2800, 2600, 700, 2750, 2650];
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
      pages.push(`${i + 1}\n${heading}${longPara(`F${i}`, i % 4 === 3 ? 900 : 2700)}`);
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
      pages.push(`${i + 1}\n${longPara(`G${i}`, 2700)}`);
      if (i % 3 === 2) pages.push(longPara(`U${i}`, 2700));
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

  it('keeps the openers of 3 parts of 10 numbered scenes each', () => {
    expectOpenersOnly(sectioned([10, 10, 10], (i) => 25 + 5 * i), 3);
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
    [1, 2, 3].map((n) => `${n}\n\n${para(`${seed}s${n}`, 45)}`).join('\n\n');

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
