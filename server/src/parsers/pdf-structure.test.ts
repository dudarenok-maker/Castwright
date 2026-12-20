import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parsePdf } from './pdf.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from './version.js';
import {
  OUTLINE_TRUST_RATIO,
  locateOutlineChapters,
  readOutlineWithPages,
  rewriteLocatedHeadings,
  selectOutlineChapters,
  type OutlinePageEntry,
} from './pdf-structure.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (f: string) => readFileSync(join(here, '__fixtures__', f));

describe('readOutlineWithPages (#6074)', () => {
  it('reads a two-part outline with ascending page indices', async () => {
    const out = await readOutlineWithPages(new Uint8Array(load('structure-outline-parts.pdf')));
    expect(out).not.toBeNull();
    expect(out).toHaveLength(2);
    const flat: number[] = [];
    for (const part of out!) {
      expect(part.children).toHaveLength(3);
      flat.push(part.pageIndex as number);
      for (const c of part.children) flat.push(c.pageIndex as number);
    }
    for (const p of flat) expect(typeof p).toBe('number');
    for (let i = 1; i < flat.length; i++) expect(flat[i]).toBeGreaterThanOrEqual(flat[i - 1]);
  });

  it('returns null when there is no outline', async () => {
    expect(await readOutlineWithPages(new Uint8Array(load('structure-typo-notes.pdf')))).toBeNull();
  });

  it('coexists with parsePdf on the same buffer in one process', async () => {
    const buf = load('structure-outline-parts.pdf');
    const parsed = await parsePdf(buf, { fileName: 'structure-outline-parts.pdf', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });
    const outline = await readOutlineWithPages(new Uint8Array(buf));
    expect(parsed.chapters.length).toBeGreaterThan(0);
    expect(outline).not.toBeNull();
    expect(buf.byteLength).toBeGreaterThan(0);
  });
});

const e = (title: string, pageIndex: number | null, children: OutlinePageEntry[] = []): OutlinePageEntry => ({
  title,
  pageIndex,
  children,
});

describe('selectOutlineChapters (#6074)', () => {
  it('drops front matter by title', () => {
    const out = selectOutlineChapters([e('Copyright', 0), e('Dedication', 1), e('The Tide', 2), e('The Reef', 5)]);
    expect(out.map((c) => c.title)).toEqual(['The Tide', 'The Reef']);
  });

  it('descends into Part, Book and Volume labels with two or more children', () => {
    const out = selectOutlineChapters([
      e('Part One', 1, [e('Arrival', 1), e('Departure', 4)]),
      e('BOOK II: The Coast', 8, [e('Landfall', 8), e('Harbour', 11)]),
      e('Volume 3', 14, [e('Ashes', 14), e('Embers', 17)]),
    ]);
    expect(out.map((c) => c.title)).toEqual(['Arrival', 'Departure', 'Landfall', 'Harbour', 'Ashes', 'Embers']);
  });

  it('keeps a part label with fewer than two children as one chapter', () => {
    const out = selectOutlineChapters([e('Part Two', 3, [e('Only', 3)])]);
    expect(out.map((c) => c.title)).toEqual(['Part Two']);
  });

  it('does not descend into a chapter holding numbered sections', () => {
    const out = selectOutlineChapters([e('The Tide', 2, [e('1.1 Low water', 2), e('1.2 High water', 3)])]);
    expect(out.map((c) => c.title)).toEqual(['The Tide']);
  });

  it('does not descend into a non-part entry with children', () => {
    const out = selectOutlineChapters([e('Partial Eclipse', 2, [e('a', 2), e('b', 3)]), e('Bookkeeping', 6, [e('x', 6), e('y', 7)])]);
    expect(out.map((c) => c.title)).toEqual(['Partial Eclipse', 'Bookkeeping']);
  });
});

describe('locateOutlineChapters (#6074)', () => {
  const pages = ['The Tide\nIt came in.', 'The Reef\nIt was sharp.', 'Aftermath\nIt ended.'];
  const text = pages.map((p) => p + '\n\n').join('');
  const pageStarts: number[] = [];
  pages.reduce((acc, p) => (pageStarts.push(acc), acc + p.length + 2), 0);

  it('locates headings on their destination pages', () => {
    const { located, ratio } = locateOutlineChapters([e('The Tide', 0), e('The Reef', 1), e('Aftermath', 2)], text, pageStarts);
    expect(ratio).toBe(1);
    expect(located.map((l) => text.slice(l.lineStart, l.lineEnd))).toEqual(['The Tide', 'The Reef', 'Aftermath']);
    expect(ratio).toBeGreaterThanOrEqual(OUTLINE_TRUST_RATIO);
  });

  it('finds a title on the next page', () => {
    const { located } = locateOutlineChapters([e('The Reef', 0)], text, pageStarts);
    expect(located).toHaveLength(1);
    expect(text.slice(located[0].lineStart, located[0].lineEnd)).toBe('The Reef');
  });

  it('matches a line that starts with a title of 4+ characters', () => {
    const t = 'Intro\nThe Tide Comes In\nbody';
    const { located } = locateOutlineChapters([e('The Tide', 0)], t, [0]);
    expect(located).toHaveLength(1);
  });

  it('locates below the ratio when the outline is out of order', () => {
    const { located, ratio } = locateOutlineChapters([e('Aftermath', 2), e('The Tide', 0), e('The Reef', 1)], text, pageStarts);
    expect(located.map((l) => l.title)).toEqual(['Aftermath']);
    expect(ratio).toBeLessThan(OUTLINE_TRUST_RATIO);
  });

  it('searches a null-page entry from the previous match within three pages', () => {
    const { located, ratio } = locateOutlineChapters([e('The Tide', 0), e('Aftermath', null)], text, pageStarts);
    expect(ratio).toBe(1);
    expect(text.slice(located[1].lineStart, located[1].lineEnd)).toBe('Aftermath');
  });
});

describe('rewriteLocatedHeadings (#6074)', () => {
  it('rewrites located lines and leaves the rest byte-identical', () => {
    const text = 'Front\nThe Tide\nIt came in.\n\nThe Reef\nSharp.';
    const { located } = locateOutlineChapters([e('The Tide', 0), e('The Reef', 0)], text, [0]);
    const out = rewriteLocatedHeadings(text, located);
    expect(out).toBe('Front\n\nChapter 1: The Tide\n\nIt came in.\n\n\nChapter 2: The Reef\n\nSharp.');
    expect(rewriteLocatedHeadings(text, [])).toBe(text);
  });
});
