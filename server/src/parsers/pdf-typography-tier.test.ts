// Pairs with pdf.ts's version-6 typography tier (#6074): typographic headings are located in the
// text with the outline's own locator and trust ratio, and tried before the numeral heuristic.
// pdf-parse and the pdfjs structure reader are mocked, so the tier's own rules are what is tested.

import { describe, expect, it, vi, beforeEach } from 'vitest';

let text = '';
let typography: Array<Array<{ text: string; size: number; bold: boolean; y: number }>> | null = null;

vi.mock('pdf-parse', () => ({
  PDFParse: class {
    async getText() {
      return { text, pages: [{ num: 1, text }] };
    }
    async getInfo() {
      return { info: {}, outline: null };
    }
    async destroy() {}
  },
}));
vi.mock('./pdf-structure.js', async (importActual) => ({
  ...(await importActual<typeof import('./pdf-structure.js')>()),
  readPdfStructure: async () => ({ outline: null, typography }),
}));

import { parsePdf } from './pdf.js';

const para = (n: number): string =>
  Array.from({ length: 12 }, (_, i) => `Sentence ${n}.${i} carries on at a reasonable length for a paragraph.`).join(' ');
const body = (titles: string[]): string => titles.map((t, i) => `${t}\n\n${para(i)}`).join('\n\n');
/* one typographic page: the titles at 20pt bold among 11pt body lines */
const page = (titles: string[]) => [
  ...titles.map((t, i) => ({ text: t, size: 20, bold: true, y: 700 - i * 100 })),
  ...Array.from({ length: 30 }, (_, i) => ({ text: `Body line number ${i} runs on at a normal length here.`, size: 11, bold: false, y: 600 - i * 12 })),
];
const run = () => parsePdf(Buffer.from(''), { fileName: 'x.pdf', extractorVersion: 6 });

beforeEach(() => {
  text = '';
  typography = null;
});

describe('parsePdf typography tier (#6074)', () => {
  const titles = ['The Lantern Road', 'Salt and Copper', 'The Night Ferry', 'A Letter From the Coast'];

  it('splits at headings it can locate', async () => {
    text = body(titles);
    typography = [page(titles)];
    const out = await run();
    expect(out.chapters.map((c) => c.title)).toEqual(titles);
  });

  it('does not split when too few of the headings are located (trust ratio)', async () => {
    /* all four are typographic headings, but only two of them are lines of the text */
    text = body(titles.slice(0, 2)).replace('Salt and Copper', 'Salt and Copper, continued in a longer line of prose');
    typography = [page(titles)];
    const out = await run();
    expect(out.chapters.map((c) => c.title)).not.toEqual(titles.slice(0, 2));
    expect(out.chapters.some((c) => /^Chapter \d+: /.test(c.title))).toBe(false);
  });

  it('reads no typography at extractor version 5', async () => {
    text = body(titles);
    typography = [page(titles)];
    const out = await parsePdf(Buffer.from(''), { fileName: 'x.pdf', extractorVersion: 5 });
    expect(out.chapters.map((c) => c.title)).not.toEqual(titles);
  });
});
