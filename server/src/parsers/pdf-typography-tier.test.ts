// Pairs with pdf.ts's version-7 typography tier (#6088): chapter-level typographic headings are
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

vi.mock('pdf-parse', () => ({
  PDFParse: class {
    async getText() {
      /* pdf-parse 2 appends `${page.text}\n\n` per page */
      return { text: pageTexts.map((t) => `${t}\n\n`).join(''), pages: pageTexts.map((text, i) => ({ num: i + 1, text })) };
    }
    async getInfo() {
      return { info: {}, outline: null };
    }
    async destroy() {}
  },
}));
vi.mock('./pdf-structure.js', async (importActual) => ({
  ...(await importActual<typeof import('./pdf-structure.js')>()),
  readPdfStructure: async () => {
    if (structureThrows) throw new Error('pdfjs cannot open this file');
    return { outline: null, typography };
  },
}));

import { parsePdf } from './pdf.js';

const para = (n: number, len: number): string => {
  let out = '';
  for (let i = 0; out.length < len; i++) out += `Sentence ${n}.${i} carries on at a reasonable length for a paragraph. `;
  return out.trim();
};
const titleOf = (i: number): string => `The Lantern Road Part ${'ABCDEFGHIJKLMNOP'[i]}`;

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

beforeEach(() => {
  pageTexts = [];
  typography = null;
  structureThrows = false;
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
