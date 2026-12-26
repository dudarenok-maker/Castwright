// Pairs with pdf.ts's version-7 typography tier (#6088) and the version-8 steps over it (#6118).
// At version 7 chapter-level typographic headings are
// located in the text with the outline's own locator and trust ratio, and the result is kept only
// when its chapter count is more than `bandChapters` (2) above the non-typography result (never below it).
// pdf-parse and the pdfjs structure reader are mocked, so the tier's own rules are what is tested.
// The mocked harness supplies multi-page text and typography: on one page the gate and the locator
// decline everything.

import { describe, expect, it, vi, beforeEach } from 'vitest';

type Line = { text: string; size: number; bold: boolean; y: number };
let pageTexts: string[] = [];
let typography: Line[][] | null = null;
let structureThrows = false;
type Entry = { title: string; pageIndex: number; children: Entry[] };
let outline: Entry[] | null = null;
/* pdf-parse's own bookmark tree, the source of the equal-count title swap. */
let bookmarks: Array<{ title: string }> | null = null;

vi.mock('pdf-parse', () => ({
  PDFParse: class {
    async getText() {
      /* pdf-parse 2 appends `${page.text}\n\n` per page */
      return { text: pageTexts.map((t) => `${t}\n\n`).join(''), pages: pageTexts.map((text, i) => ({ num: i + 1, text })) };
    }
    async getInfo() {
      return { info: {}, outline: bookmarks };
    }
    async destroy() {}
  },
}));
vi.mock('./pdf-structure.js', async (importActual) => ({
  ...(await importActual<typeof import('./pdf-structure.js')>()),
  /* Like the real reader: typography is read only when the caller asks for it. */
  readPdfStructure: async (_data: Uint8Array, needTypography: (o: Entry[] | null) => boolean) => {
    if (structureThrows) throw new Error('pdfjs cannot open this file');
    return { outline, typography: needTypography(outline) ? typography : null };
  },
}));

import { parsePdf } from './pdf.js';

const para = (n: number, len: number): string => {
  let out = '';
  for (let i = 0; out.length < len; i++) out += `Sentence ${n}.${i} carries on at a reasonable length for a paragraph. `;
  return out.trim();
};
const titleOf = (i: number): string => `The Lantern Road Part ${'ABCDEFGHIJKLMNOPQRSTUVWX'[i]}`;
const entry = (title: string, pageIndex: number): Entry => ({ title, pageIndex, children: [] });
const letters = (n: number): string => `${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[Math.floor(n / 26)]}${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[n % 26]}`;

/* `k` chapters, two pages each: the heading (18 pt bold) tops the first page, 3,500+ characters of
   body per page. The text carries no "Chapter" keyword, so the non-typography reading of it is a
   single chapter and the typography reading is `k`. */
function build(k: number): void {
  pageTexts = [];
  typography = [];
  for (let c = 0; c < k; c++) {
    for (let p = 0; p < 2; p++) {
      const lines: Line[] = [];
      const parts: string[] = [];
      if (p === 0) {
        lines.push({ text: titleOf(c), size: 18, bold: true, y: 740 });
        parts.push(titleOf(c));
      }
      const body = para(c * 2 + p, 3600);
      parts.push(body);
      for (let i = 0; i < 40; i++) lines.push({ text: `Body line ${c}.${p}.${i} runs on at a normal length here.`, size: 11, bold: false, y: 700 - i * 12 });
      pageTexts.push(parts.join('\n\n'));
      typography.push(lines);
    }
  }
}
const run = (extractorVersion = 7) => parsePdf(Buffer.from(''), { fileName: 'x.pdf', extractorVersion });

describe('parsePdf — Japanese outline titles (#6245)', () => {
  it('gives a located outline title back without its reading', async () => {
    const titles = ['港町《みなとまち》', '灯台《とうだい》の夜'];
    pageTexts = titles.map((t) => `${t}\nこれはながいぶんです。それはながいよるでした。`);
    outline = titles.map((t, i) => entry(t, i));
    const out = await run(9);
    expect(out.chapters.map((c) => c.title)).toEqual(['港町', '灯台の夜']);
  });

  /* Every other heading is a chapter line, so the plain reading gives 8 chapters whose titles
     rule C also finds: it may replace them, also when the headings carry readings. */
  it('rule C knows the base titles in headings that carry readings', async () => {
    const heading = (u: number): string =>
      u % 2 === 0 ? `第${u / 2 + 1}章 港町《みなとまち》の夜` : `灯台${letters(u)}の朝《あさ》`;
    buildMidPage(16, () => null, heading);
    expect((await run(9)).chapters).toHaveLength(16);
  });
});

beforeEach(() => {
  pageTexts = [];
  typography = null;
  structureThrows = false;
  outline = null;
  bookmarks = null;
});

/* `k` headings (18 pt bold) partway down a page, below five body lines, one every two pages. With
   `firstAtTop` the first one opens the book, so rule C's reading has no preamble chapter. `opener`
   puts a plain-text line above unit u's lead (text only), for a base split of its own. */
function buildMidPage(k: number, opener: (u: number) => string | null = () => null, title = titleOf): void {
  pageTexts = [];
  typography = [];
  let serial = 0;
  const body = (): Line => ({ text: `Body ${letters(serial++)} runs on at a normal length in this place.`, size: 11, bold: false, y: 0 });
  for (let u = 0; u < k; u++) {
    for (let p = 0; p < 2; p++) {
      const lines: Line[] = [];
      const parts: string[] = [];
      if (p === 0) {
        const head = opener(u);
        if (head) parts.push(head);
        if (u > 0 || head) {
          for (let i = 0; i < 5; i++) lines.push(body());
          parts.push(para(1000 + u, 300));
        }
        lines.push({ text: title(u), size: 18, bold: true, y: 0 });
        parts.push(title(u));
      }
      parts.push(para(u * 2 + p, 3600));
      for (let i = 0; i < 40; i++) lines.push(body());
      pageTexts.push(parts.join('\n\n'));
      typography.push(lines.map((l, i) => ({ ...l, y: 740 - i * 12 })));
    }
  }
}

describe('parsePdf version 8 steps (#6118)', () => {
  const titles = (out: { chapters: Array<{ title: string }> }) => out.chapters.map((c) => c.title);
  const bodies = (out: { chapters: Array<{ body: string }> }) => out.chapters.map((c) => c.body);
  /* Headings at page tops, bookmarks one number ahead of them, no typography. */
  const buildPrefixed = (k: number): void => {
    build(k);
    typography = null;
    outline = Array.from({ length: k }, (_, i) => entry(`${i + 1}. ${titleOf(i)}`, i * 2));
  };

  it('a stripped outline needs more than 2 extra chapters: 2 keeps the base', async () => {
    buildPrefixed(3);
    const base = await run(7);
    expect(base.chapters).toHaveLength(1);
    const out = await run(8);
    expect(titles(out)).toEqual(titles(base));
    expect(bodies(out)).toEqual(bodies(base));
  });

  it('a stripped outline needs more than 2 extra chapters: 3 replaces it', async () => {
    buildPrefixed(4);
    expect((await run(7)).chapters).toHaveLength(1);
    expect(titles(await run(8))).toEqual(Array.from({ length: 4 }, (_, i) => titleOf(i)));
  });

  it('rule C needs more than 2 extra chapters: 2 keeps the base', async () => {
    buildMidPage(3);
    const base = await run(7);
    expect(base.chapters).toHaveLength(1);
    const out = await run(8);
    expect(titles(out)).toEqual(titles(base));
    expect(bodies(out)).toEqual(bodies(base));
  });

  it('rule C needs more than 2 extra chapters: 3 replaces it', async () => {
    buildMidPage(4);
    expect((await run(7)).chapters).toHaveLength(1);
    expect(titles(await run(8))).toEqual(Array.from({ length: 4 }, (_, i) => titleOf(i)));
  });

  it('rule C keeps a split whose titles it did not find', async () => {
    buildMidPage(16, (u) => (u % 2 === 0 ? `Chapter ${u / 2 + 1}` : null));
    const base = await run(7);
    expect(base.chapters).toHaveLength(8);
    const out = await run(8);
    expect(titles(out)).toEqual(titles(base));
    expect(bodies(out)).toEqual(bodies(base));
  });

  it('rule C compares the titles the base had before the bookmark titles went over them', async () => {
    buildMidPage(16, (u) => (u % 2 === 0 ? `Chapter ${u / 2 + 1}` : null));
    /* One bookmark per base chapter, and each ends with a heading rule C finds; none is in the
       text as written, so the outline is not trusted. */
    bookmarks = Array.from({ length: 8 }, (_, i) => ({ title: `Chapter ${i + 1} - ${titleOf(i * 2)}` }));
    outline = bookmarks.map((b, i) => entry(b.title, i * 4));
    const base = await run(7);
    expect(titles(base)).toEqual(bookmarks.map((b) => b.title));
    const out = await run(8);
    expect(titles(out)).toEqual(titles(base));
    expect(bodies(out)).toEqual(bodies(base));
  });

  it('rule C does not have to keep the titles of a base of 3', async () => {
    buildMidPage(8, (u) => (u % 3 === 0 ? `Chapter ${u / 3 + 1}` : null));
    expect((await run(7)).chapters).toHaveLength(3);
    const out = await run(8);
    expect(titles(out)).toEqual(expect.arrayContaining(Array.from({ length: 8 }, (_, i) => titleOf(i))));
  });

  it('wrapped Part bookmarks do not replace titled chapters', async () => {
    build(20);
    for (const page of [0, 20]) {
      const which = page === 0 ? 'Northern' : 'Southern';
      pageTexts[page] = pageTexts[page].replace('\n\n', `\n\nThe Long Coast of the\n${which} Salt Marshes\n\n`);
    }
    outline = [entry('The Long Coast of the Northern Salt Marshes', 0), entry('The Long Coast of the Southern Salt Marshes', 20)];
    const pageTop = Array.from({ length: 20 }, (_, i) => titleOf(i));
    expect(titles(await run(7))).toEqual(pageTop);
    expect(titles(await run(8))).toEqual(pageTop);
  });

  it('a trusted outline also finds its wrapped heading at version 8, not at 7', async () => {
    build(6);
    typography = null;
    const long = 'The Long Coast of the Northern Salt Marshes';
    pageTexts[10] = pageTexts[10].replace(titleOf(5), 'The Long Coast of the\nNorthern Salt Marshes');
    outline = [...Array.from({ length: 5 }, (_, i) => entry(titleOf(i), i * 2)), entry(long, 10)];
    const five = Array.from({ length: 5 }, (_, i) => titleOf(i));
    expect(titles(await run(7))).toEqual(five);
    expect(titles(await run(8))).toEqual([...five, long]);
  });

  /* The first bookmark's printed heading differs from it, and the bookmark's own words wrap over two
     body lines below the `skipped` headings: joining them moves the cursor past those. */
  const buildLateWrap = (k: number, skipped = ['Alder', 'Birch']): void => {
    build(k);
    typography = null;
    const above = skipped.flatMap((title, i) => [title, para(900 + i, 300)]);
    pageTexts[0] = [titleOf(0), ...above, 'The Tide\nand Reef', para(902, 3000)].join('\n\n');
    const later = Array.from({ length: k - 1 }, (_, i) => entry(titleOf(i + 1), (i + 1) * 2));
    outline = [entry('The Tide and Reef', 0), ...skipped.map((title) => entry(title, 0)), ...later];
  };

  it('a trusted outline keeps its version 7 split when wrapped headings drop it under the trust ratio', async () => {
    buildLateWrap(3);
    const at7 = await run(7);
    expect(titles(at7)).toEqual(expect.arrayContaining(['Alder', 'Birch']));
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });

  it('a trusted outline keeps its version 7 split when wrapped headings locate fewer, still trusted', async () => {
    buildLateWrap(8);
    const at7 = await run(7);
    expect(titles(at7)).toEqual(expect.arrayContaining(['Alder', 'Birch']));
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });

  it('a trusted outline keeps its version 7 split when a wrapped heading is gained at the cost of another', async () => {
    buildLateWrap(8, ['Alder']);
    const at7 = await run(7);
    expect(titles(at7)).toContain('Alder');
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });

  it('a trusted outline keeps its version 7 split when wrapped headings move one to a repeat of its title', async () => {
    buildLateWrap(8, ['Alder']);
    pageTexts[0] += `\n\nAlder\n\n${para(904, 300)}`;
    const at7 = await run(7);
    expect(titles(at7)).toContain('Alder');
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });

  it('a trusted outline keeps its version 7 split when the repeat of a passed title is wrapped', async () => {
    buildLateWrap(8, ['Alder Grove']);
    pageTexts[0] += `\n\nAlder\nGrove\n\n${para(904, 300)}`;
    const at7 = await run(7);
    expect(titles(at7)).toContain('Alder Grove');
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });

  it('a trusted outline keeps its version 7 split when a passed prefix match moves to another', async () => {
    buildLateWrap(8, ['Alder Grove']);
    pageTexts[0] = pageTexts[0].replace('Alder Grove', 'Alder Grove, at first light');
    pageTexts[0] += `\n\nAlder Grove, at dusk\n\n${para(904, 300)}`;
    const at7 = await run(7);
    expect(titles(at7)).toContain('Alder Grove');
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });

  it('a trusted outline keeps its version 7 split when a passed prefix match moves to a wrapped line', async () => {
    buildLateWrap(8, ['Alder Grove']);
    pageTexts[0] = pageTexts[0].replace('Alder Grove', 'Alder Grove, at first light');
    pageTexts[0] += `\n\nAlder\nGrove\n\n${para(904, 300)}`;
    const at7 = await run(7);
    expect(titles(at7)).toContain('Alder Grove');
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });

  it('a trusted outline keeps its version 7 split when a moved heading lets another move back to an unwrapped line', async () => {
    buildLateWrap(8, ['Alder Grove']);
    /* The first bookmark's wrapped heading comes before the line its prefix match took, with the
       second title's own line between the two. */
    pageTexts[0] = [
      titleOf(0),
      'The Tide\nand Reef',
      para(900, 300),
      'Alder Grove',
      para(901, 300),
      'The Tide and Reef, as it was called.',
      para(902, 300),
      'Alder Grove, at first light',
      para(903, 3000),
    ].join('\n\n');
    const at7 = await run(7);
    expect(titles(at7)).toContain('Alder Grove');
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });

  it('a trusted outline moves a heading off a row that only the wrapped pass reads as contents', async () => {
    build(8);
    typography = null;
    /* `Alder Grove` and the two wrapped titles under it read as a contents list only at version 8;
       the wrapped `Alder` / `Grove` below the list is the heading. */
    pageTexts[0] = [titleOf(0), 'Alder Grove\nBirch\nHollow\nCedar\nMoor', para(900, 300), 'Alder\nGrove', para(901, 3000)].join('\n\n');
    const later = Array.from({ length: 7 }, (_, i) => entry(titleOf(i + 1), (i + 1) * 2));
    outline = [...['Alder Grove', 'Birch Hollow', 'Cedar Moor'].map((title) => entry(title, 0)), ...later];
    const at7 = await run(7);
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    const at = titles(out).indexOf('Alder Grove');
    expect(bodies(at7)[at]).toContain('Cedar\nMoor');
    expect(bodies(out)[at]).not.toContain('Cedar\nMoor');
  });

  it('a wrapped contents row does not stop wrapped headings being found', async () => {
    build(12);
    typography = null;
    const long = ['The Long Coast of the Northern Salt Marshes', 'The Long Coast of the Southern Salt Marshes'];
    const wrap = (title: string): string => title.replace(' of the ', ' of the\n');
    const names = Array.from({ length: 12 }, (_, i) => titleOf(i));
    names[0] = 'The Tide';
    names[1] = long[0];
    names[5] = long[1];
    /* The strict pass cannot read the wrapped row, so the row above it is not seen as contents. */
    const rows = names.map(wrap).join('\n');
    pageTexts[0] = [rows, 'The Tide', para(900, 3000)].join('\n\n');
    for (const c of [1, 5]) pageTexts[c * 2] = pageTexts[c * 2].replace(titleOf(c), wrap(names[c]));
    outline = names.map((name, i) => entry(name, i * 2));
    expect(titles(await run(7))).not.toEqual(expect.arrayContaining(long));
    expect(titles(await run(8))).toEqual(expect.arrayContaining(names));
  });

  it('a trusted outline keeps its version 7 split when an exact heading is left outside the wrapped pass window', async () => {
    build(8);
    typography = null;
    /* The first bookmark's wrapped heading is a page before the line its prefix match took. The second
       has no destination, so its window starts at the first: it then ends before the exact line. */
    pageTexts[0] = [titleOf(0), 'The Tide\nand Reef', para(900, 3000)].join('\n\n');
    pageTexts[1] = ['The Tide and Reef, as it was called.', para(901, 3000)].join('\n\n');
    pageTexts[2] = ['Alder\nGrove', para(902, 3000)].join('\n\n');
    pageTexts[4] = ['Alder Grove', para(903, 3000)].join('\n\n');
    const later = Array.from({ length: 5 }, (_, i) => entry(titleOf(i + 3), (i + 3) * 2));
    outline = [entry('The Tide and Reef', 0), { title: 'Alder Grove', pageIndex: null as unknown as number, children: [] }, ...later];
    const at7 = await run(7);
    expect(titles(at7)).toContain('Alder Grove');
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });

  it('a trusted outline moves a prefix-matched heading to its wrapped line', async () => {
    build(6);
    typography = null;
    const long = 'The Long Coast of the Northern Salt Marshes';
    pageTexts[10] = [`${long} is where it starts.`, 'The Long Coast of the\nNorthern Salt Marshes', para(903, 3000)].join('\n\n');
    outline = [...Array.from({ length: 5 }, (_, i) => entry(titleOf(i), i * 2)), entry(long, 10)];
    const at7 = await run(7);
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)[5]).not.toContain('is where it starts');
  });

  it('rule C never replaces a trusted outline', async () => {
    buildMidPage(16);
    outline = [entry(titleOf(0), 0), entry(titleOf(8), 16)];
    const at7 = await run(7);
    expect(titles(at7)).toEqual([titleOf(0), titleOf(8)]);
    const out = await run(8);
    expect(titles(out)).toEqual(titles(at7));
    expect(bodies(out)).toEqual(bodies(at7));
  });
});

describe('parsePdf typography tier (#6088)', () => {
  it('splits at the chapter-level headings it can locate', async () => {
    build(6);
    const out = await run();
    expect(out.chapters.map((c) => c.title)).toEqual(Array.from({ length: 6 }, (_, i) => titleOf(i)));
  });

  it('reads no typography at extractor version 6', async () => {
    build(6);
    const out = await run(6);
    expect(out.chapters.map((c) => c.title)).not.toEqual(Array.from({ length: 6 }, (_, i) => titleOf(i)));
  });

  /* Band edges. The non-typography reading of this text is one chapter (checked below), so
     k headings are a difference of k - 1. */
  it('keeps the non-typography text and titles at a difference of exactly 2 (band edge)', async () => {
    build(3);
    const plain = await run(6);
    expect(plain.chapters).toHaveLength(1);
    const out = await run();
    expect(out.chapters).toHaveLength(1);
    expect(out.chapters.map((c) => c.title)).toEqual(plain.chapters.map((c) => c.title));
    expect(out.chapters.map((c) => c.body)).toEqual(plain.chapters.map((c) => c.body));
  });

  it('keeps the non-typography result at a difference of 0 and 1 too', async () => {
    build(2);
    const plain = await run(6);
    const out = await run();
    expect(out.chapters.map((c) => c.title)).toEqual(plain.chapters.map((c) => c.title));
    expect(out.chapters.map((c) => c.body)).toEqual(plain.chapters.map((c) => c.body));
  });

  it('uses typography at a difference of exactly 3 (band edge)', async () => {
    build(4);
    expect((await run(6)).chapters).toHaveLength(1);
    const out = await run();
    expect(out.chapters).toHaveLength(4);
  });

  /* "Only ever add chapters" (the owner's 2026-12-21 ruling): the typography result is used only
     when it finds strictly more chapters than the non-typography result, even outside the band. Here
     4 headings are typographic but the text also carries 6 bare numeral openers (which only the non-typography path
     normalizes into chapters), so the
     non-typography reading has more chapters than typography and stands, text and titles included. */
  it('keeps the non-typography result when typography finds fewer chapters, even outside the band', async () => {
    build(3);
    pageTexts = pageTexts.map((t, i) => `${t}\n\n${i + 1}\n\nThe road bends toward the harbour\n\n${para(i, 600)}`);
    const plain = await run(6);
    expect(plain.chapters.length).toBeGreaterThan(3 + 2);
    const out = await run();
    expect(out.chapters.map((c) => c.title)).toEqual(plain.chapters.map((c) => c.title));
    expect(out.chapters.map((c) => c.body)).toEqual(plain.chapters.map((c) => c.body));
  });

  it('a structure read that throws still imports on the non-typography path', async () => {
    build(6);
    structureThrows = true;
    const out = await run();
    const plain = await run(6);
    expect(out.chapters.map((c) => c.body)).toEqual(plain.chapters.map((c) => c.body));
    expect((await run(8)).chapters.map((c) => c.body)).toEqual(plain.chapters.map((c) => c.body));
  });

  it('a typography read that is unusable declines the tier instead of failing the import', async () => {
    build(6);
    typography = [null as unknown as Line[], ...(typography ?? []).slice(1)];
    const out = await run();
    const plain = await run(6);
    expect(out.chapters.map((c) => c.body)).toEqual(plain.chapters.map((c) => c.body));
  });

  it('declines on one page (the gate needs at least 2 headings and pages / 2 >= 2)', async () => {
    build(6);
    pageTexts = [pageTexts.join('\n\n')];
    typography = [(typography ?? []).flat()];
    const out = await run();
    expect(out.chapters.map((c) => c.title)).not.toEqual(Array.from({ length: 6 }, (_, i) => titleOf(i)));
  });
});
