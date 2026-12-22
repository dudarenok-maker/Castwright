import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
   The outline fixtures run at the current extractor version (8) and pass through the outline
   tier, which arrived at version 6 and carries on unchanged. The two typography fixtures are
   3 pages with chapters of about 1,600 characters, which the chapter-level gate (at most
   pages / 2 headings, each at least 3,000 characters apart) always declines, so they stay
   `it.fails`; the multi-page fixture below carries the typography tier (#6088). */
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
    // too short for the typography tier's gate (3 pages, chapters under 3,000 characters)
    it.fails(`${file} yields ${count} chapters, each with a real body`, async () => {
      const out = await run(file);
      expect(out.chapters).toHaveLength(count);
      for (const c of out.chapters) expect(c.body.length).toBeGreaterThan(500);
    });
  }

  /* Headings that are only a numeral are left to the numeral heuristic, which also takes the title
     line under them: the bare-numeral fixture keeps its v5 titles at 7. */
  it('bare-numeral headings stay with the numeral heuristic and keep their titles', async () => {
    const file = 'gutenberg-alice-bare-numeral.pdf';
    const v5 = await run(file, 5);
    const v7 = await run(file, 7);
    expect(v7.chapters.map((c) => c.title)).toEqual(v5.chapters.map((c) => c.title));
    expect(v7.chapters.map((c) => c.body)).toEqual(v5.chapters.map((c) => c.body));
  });

  /* No outline and no typographic signal: one font at one size, bare numeral openers (a plain-text
     document printed to PDF). The typography tier finds no headings and the result is the version 6
     one, byte for byte. */
  it('a PDF with no outline and no typographic signal reads the same at 7 as at 6', async () => {
    const pdf = plainNumeralPdf();
    const v6 = await parsePdfAt(pdf, { fileName: 'plain.pdf', extractorVersion: 6 });
    const v7 = await parsePdfAt(pdf, { fileName: 'plain.pdf', extractorVersion: 7 });
    expect(v7.chapters.some((c) => /^Chapter \d+: /.test(c.title))).toBe(false);
    expect(v7.chapters.map((c) => c.title)).toEqual(v6.chapters.map((c) => c.title));
    expect(v7.chapters.map((c) => c.body)).toEqual(v6.chapters.map((c) => c.body));
  });

  /* The multi-page generated fixture (Task 2): 8 chapters at 18 pt on page tops, bold 14 pt
     section heads below the top, no outline. */
  it('structure-typography-chapters.pdf yields 8 chapters at version 7, each with a real body', async () => {
    const out = await run('structure-typography-chapters.pdf', 7);
    expect(out.chapters).toHaveLength(8);
    for (const c of out.chapters) expect(c.body.length).toBeGreaterThan(3000);
  });

  /* The same book with a floated 44 pt drop cap on each chapter's first paragraph (the reviewer's
     repro for #6088). Chromium paints the floated letter before the heading, so the text layer reads
     `T`, `The Lantern Road`, `hat morning...`: the letter is a one-character line far larger than the
     heading and never a heading itself. The letter stays displaced (the body starts mid-word, the
     letter trails the previous chapter): re-joining it is follow-up #6102, so no body assertion on the
     first word. The roman twin opens on I / M / L / D / C, which a bare-numeral read takes for numerals. */
  const REAL_TITLES = ['The Lantern Road', 'A Letter From the Coast', 'Salt and Copper', 'The Night Ferry', "The Clockwright's Debt", 'Low Water', 'The Net Loft', 'Last Light at the Bar'];
  for (const file of ['structure-typography-dropcap.pdf', 'structure-typography-dropcap-roman.pdf']) {
    it(`${file} yields the 8 real chapter titles and no one-letter title`, async () => {
      const out = await run(file, 7);
      for (const c of out.chapters) expect(c.title).not.toMatch(/^\p{L}$/u);
      /* Known limit (#6102): the first chapter's drop cap precedes its heading, so the text before
         the first heading is that one letter, a front chapter of one character titled `Chapter 1`. */
      const [front, ...rest] = out.chapters;
      expect(front.body.trim()).toMatch(/^\p{L}$/u);
      expect(rest.map((c) => c.title)).toEqual(REAL_TITLES);
    });
  }

  it('a book pinned to version 6 reads the typography fixture byte-identically to the pre-typography pipeline', async () => {
    const file = 'structure-typography-chapters.pdf';
    const pdf = readFileSync(join(here, '__fixtures__', file));
    const parser = new PDFParse({ data: new Uint8Array(pdf) });
    let raw: string;
    const starts: number[] = [];
    try {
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
    const expected = parseText(normalizePdfText(raw, starts), { fileName: file, format: 'plaintext', extractorVersion: 6 });
    const v6 = await run(file, 6);
    expect(v6.chapters.map((c) => c.body)).toEqual(expected.chapters.map((c) => c.body));
    expect(v6.chapters.map((c) => c.title)).toEqual(expected.chapters.map((c) => c.title));
    /* and the typography tier does change this book at 7 */
    expect((await run(file, 7)).chapters).toHaveLength(8);
    expect(v6.chapters).not.toHaveLength(8);
  });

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

/* #6118: the three version 8 shapes, generated by docs/testing/6074-make-structure-fixtures.mjs.
   The version 7 rows were recorded from the version 7 code before version 8 was wired in:
   [title, body length, first 16 hex digits of the body's SHA-256]. */
describe('real pdf-parse 2 - numbered, wrapped and mid-page headings (#6118)', () => {
  const run = async (file: string, extractorVersion: number) =>
    parsePdfAt(readFileSync(join(here, '__fixtures__', file)), { fileName: file, extractorVersion });
  const record = (chapters: Array<{ title: string; body: string }>) =>
    chapters.map((c) => [c.title, c.body.length, createHash('sha256').update(c.body).digest('hex').slice(0, 16)]);

  const cases: Array<{ file: string; at8: string[]; at7: Array<[string, number, string]> }> = [
    {
      file: 'structure-outline-prefixed.pdf',
      at8: [
        'Before the Lamps',
        '1. The Tollhouse Stair',
        '2. A Basket of Grey Wool',
        '3. What the Tanner Remembered',
        '4. The Long Account of the Winter the Harbour Froze From Wall to Wall',
        '5. Pitch and Tallow',
        '6. The Keeper of the Weir',
      ],
      at7: [['Chapter 1', 16434, 'fc25eb372b613ec5']],
    },
    {
      file: 'structure-typography-midpage.pdf',
      at8: [
        'Before the Lamps',
        '1. The Tollhouse Stair',
        '2. A Basket of Grey Wool',
        '3. What the Tanner Remembered',
        '4. The Frozen Harbour',
        '5. Pitch and Tallow',
        '6. The Keeper of the Weir',
        "7. The Chandler's Window",
        '8. Slack Water',
      ],
      at7: [['Chapter 1', 50071, '5c679a914fb98771']],
    },
    {
      file: 'structure-outline-one-numbered.pdf',
      at8: [
        'The Tollhouse Stair',
        'A Basket of Grey Wool',
        '3. The Third Bell',
        'The Frozen Harbour',
        'Pitch and Tallow',
        'The Keeper of the Weir',
        "The Chandler's Window",
        'Slack Water',
        'The Rope Walk',
        'Home by the Causeway',
      ],
      at7: [
        ['The Tollhouse Stair', 1606, '58890ff981be57a5'],
        ['A Basket of Grey Wool', 1577, '14cde387acdf5319'],
        ['3. The Third Bell', 1601, 'cecf00a82d0b0180'],
        ['The Frozen Harbour', 1583, 'd70183f7f11c7aac'],
        ['Pitch and Tallow', 1558, 'a3606331c95ea7c1'],
        ['The Keeper of the Weir', 1589, '95eff094501d8a69'],
        ["The Chandler's Window", 1563, '078c86090f85920a'],
        ['Slack Water', 1583, 'fca9e6c18631cfbb'],
        ['The Rope Walk', 1606, '58890ff981be57a5'],
        ['Home by the Causeway', 1577, '49bf5d641942ba1f'],
      ],
    },
  ];
  for (const { file, at8, at7 } of cases) {
    it(`${file} yields ${at8.length} chapters with their titles at version 8`, async () => {
      const out = await run(file, 8);
      expect(out.chapters.map((c) => c.title)).toEqual(at8);
      for (const c of out.chapters) expect(c.body.length).toBeGreaterThan(500);
    });
    it(`${file} reads at version 7 as recorded`, async () => {
      expect(record((await run(file, 7)).chapters)).toEqual(at7);
    });
  }

  it('a trusted outline is never stripped', async () => {
    const out = await run('structure-outline-one-numbered.pdf', 8);
    expect(out.chapters).toHaveLength(10);
    expect(out.chapters[2].title).toBe('3. The Third Bell');
  });
});

/* A hand-built PDF: Helvetica 12 only, one page per chapter, each opening with a bare numeral. */
function plainNumeralPdf(): Buffer {
  const objs: string[] = [];
  const pages = 4;
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let n = 1; n <= pages; n++) {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${4 + (n - 1) * 2 + 1} 0 R >>`);
    const lines = [String(n), ''];
    for (let k = 0; k < [44, 26, 48, 34][n - 1]; k++) lines.push(`The harbour clerk carried ledger ${n} down to the quay, line ${k}, and counted the lamps.`);
    const body = 'BT /F1 12 Tf 14 TL 50 740 Td ' + lines.map((l) => `(${l}) Tj T*`).join(' ') + ' ET';
    objs.push(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
