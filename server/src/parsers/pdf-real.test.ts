import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PDFParse } from 'pdf-parse';
import { parsePdf as parsePdfAt, extractOutlineTitles, normalizePdfText } from './pdf.js';
import { parseText } from './text.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from './version.js';

/* parsePdf takes the book's extractor version (#5564); these cases run at the current one. */
const parsePdf = (buf: Buffer, opts: { fileName?: string }) =>
  parsePdfAt(buf, { ...opts, extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });

/* Un-mocked guard for the pdf-parse 2 + bundled-pdfjs upgrade (deps round 3).

   pdf.test.ts vi.mock()s pdf-parse, so it would stay green even if the real
   v2 ESM import, getText page-joining, or getInfo().outline wiring broke. This
   spec drives the REAL pdf-parse 2 against a committed fixture (a loose,
   recovery-mode body with a 2-entry bookmark outline) to prove:
     1. parsePdf runs end-to-end without throwing,
     2. getText({pageJoiner:''}) does NOT leak the '-- N of M --' page marker
        pdf-parse 2 appends by default (which would pollute chapter detection),
     3. getInfo().outline — the bookmark source extractOutlineTitles consumes,
        now that the separate pdfjs-dist reader is gone — reads the real titles. */

const here = dirname(fileURLToPath(import.meta.url));
const fixture = readFileSync(join(here, '__fixtures__', 'outline-sample.pdf'));

describe('real pdf-parse 2 — parsePdf end-to-end', () => {
  it('parses the fixture without crashing and returns a pdf manuscript', async () => {
    const out = await parsePdf(fixture, { fileName: 'outline-sample.pdf' });
    expect(out.format).toBe('pdf');
    expect(out.chapters.length).toBeGreaterThanOrEqual(1);
  });

  it('suppresses pdf-parse 2 default per-page "-- N of M --" markers in the body', async () => {
    const out = await parsePdf(fixture, { fileName: 'outline-sample.pdf' });
    const joined = out.chapters.map((c) => c.body).join('\n');
    expect(joined).not.toMatch(/--\s*\d+\s+of\s+\d+\s*--/);
  });

  it('reads the bookmark outline via getInfo().outline (extractOutlineTitles source)', async () => {
    const parser = new PDFParse({ data: new Uint8Array(fixture) });
    try {
      const { outline } = await parser.getInfo();
      expect(extractOutlineTitles(outline)).toEqual([
        'The Berth at Liverpool',
        'A Manifest Two Names Short',
      ]);
    } finally {
      await parser.destroy();
    }
  });
});

/* #6046: a PDF whose chapter openers are bare numerals ("1", "2", ...) on their
   own line, the commonest shape in the library sweep (docs/testing/6046-pdf-chapter-detection.md).
   Public-domain fixture: Alice chapters I-IV, headings rewritten to numerals by
   docs/testing/6046-make-fixture.mjs. The expected count is the number of source
   chapters (4), the way an EPUB of the same book reports it. The TXT twin
   (gutenberg-alice-bare-numeral.txt) shares the gap through parseText; the fix
   in #6054 is PDF-side normalisation, so the TXT path stays unchanged. */
describe('real pdf-parse 2 - bare-numeral chapter headings (#6046)', () => {
  it('detects one chapter per numbered opener, each with a real body', async () => {
    const pdf = readFileSync(join(here, '__fixtures__', 'gutenberg-alice-bare-numeral.pdf'));
    const out = await parsePdf(pdf, { fileName: 'gutenberg-alice-bare-numeral.pdf' });
    expect(out.chapters).toHaveLength(4);
    for (const c of out.chapters) expect(c.body.length).toBeGreaterThan(500);
  });
});

/* #6046 (PR #6061 review): a folio drawn FIRST on each page (a header page number)
   reaches pdf-parse 2 as a lone numeral after the page-boundary blank line, so it is a
   bare-numeral candidate on every page. The roman-headed book below splits correctly
   at v4; v5 must not turn its 22 pages into 22 "chapters". Regenerate the fixture with
   docs/testing/6046-make-folio-fixture.mjs. */
describe('real pdf-parse 2 - running header folio is not a chapter opener (#6046)', () => {
  it('keeps the v4 chapter split instead of one chapter per page', async () => {
    const pdf = readFileSync(join(here, '__fixtures__', 'folio-header-roman.pdf'));
    const v4 = await parsePdfAt(pdf, { fileName: 'folio-header-roman.pdf', extractorVersion: 4 });
    const v5 = await parsePdf(pdf, { fileName: 'folio-header-roman.pdf' });
    expect(v4.chapters.length).toBeLessThan(10);
    expect(v5.chapters.map((c) => c.title)).toEqual(v4.chapters.map((c) => c.title));
  });
});

/* #6074: generated outline / typography fixtures (docs/testing/6074-make-structure-fixtures.mjs).
   Each is a shape numbers alone cannot tell apart; the extractor at version 5 gets it wrong.
   The outline fixtures pass at version 6 (the outline tier); the typography ones are still
   `it.fails`, held back from version 6 (#6088). */
describe('real pdf-parse 2 - structural chapter shapes (#6074)', () => {
  const run = async (file: string, extractorVersion = MANUSCRIPT_EXTRACTOR_VERSION) =>
    parsePdfAt(readFileSync(join(here, '__fixtures__', file)), { fileName: file, extractorVersion });
  const outlineCases: Array<[string, number]> = [
    /* The fixture has four chapters and a "Notes" section of seven one-line notes. "Notes" is a
       front-matter title (decision 2 of #6074: the existing filter applies), so the outline names
       four chapters and the notes stay at the end of the last. Task 2 counted Notes as a fifth. */
    ['structure-outline-notes.pdf', 4],
    ['structure-outline-sections.pdf', 4],
    ['structure-outline-parts.pdf', 6],
  ];
  for (const [file, count] of outlineCases) {
    it(`${file} yields ${count} chapters, each with a real body`, async () => {
      const out = await run(file);
      expect(out.chapters).toHaveLength(count);
      for (const c of out.chapters) expect(c.body.length).toBeGreaterThan(500);
    });
  }
  const typoCases: Array<[string, number]> = [
    ['structure-typo-notes.pdf', 5],
    ['structure-typo-sections.pdf', 4],
  ];
  for (const [file, count] of typoCases) {
    // #6088
    it.fails(`${file} yields ${count} chapters, each with a real body`, async () => {
      const out = await run(file);
      expect(out.chapters).toHaveLength(count);
      for (const c of out.chapters) expect(c.body.length).toBeGreaterThan(500);
    });
  }

  it('a book pinned to version 5 is byte-identical to the pre-outline pipeline', async () => {
    const file = 'structure-outline-parts.pdf';
    const pdf = readFileSync(join(here, '__fixtures__', file));
    /* the version 5 pipeline written out: pdf-parse text, bare-numeral rewrite, parseText */
    const parser = new PDFParse({ data: new Uint8Array(pdf) });
    let raw: string;
    let outline: unknown;
    const starts: number[] = [];
    try {
      outline = (await parser.getInfo()).outline;
      const r = await parser.getText({ pageJoiner: '' });
      raw = r.text;
      let at = 0;
      for (const p of r.pages) {
        starts.push(at);
        at += p.text.length + 2;
      }
    } finally {
      await parser.destroy();
    }
    const expected = parseText(normalizePdfText(raw, starts), { fileName: file, format: 'plaintext', extractorVersion: 5 });
    const v5 = await run(file, 5);
    expect(v5.chapters.map((c) => c.body)).toEqual(expected.chapters.map((c) => c.body));
    /* titles too: they feed the title refresh. The version 5 title step is the count-matched outline replacement. */
    const outlineTitles = extractOutlineTitles(outline);
    const expectedTitles =
      outlineTitles && outlineTitles.length === expected.chapters.length ? outlineTitles : expected.chapters.map((c) => c.title);
    expect(v5.chapters.map((c) => c.title)).toEqual(expectedTitles);
    /* and the outline tier does change this book at 6 */
    expect((await run(file, 6)).chapters).toHaveLength(6);
  });

  it('an outline whose titles cannot be located falls back to the version 5 result', async () => {
    const file = 'outline-sample.pdf'; // outline titles are not headings in its text
    const v5 = await run(file, 5);
    const v6 = await run(file, 6);
    expect(v6.chapters.map((c) => c.body)).toEqual(v5.chapters.map((c) => c.body));
  });
});
