import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parsePdf } from './pdf.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from './version.js';
import { parseText } from './text.js';
import {
  OUTLINE_TRUST_RATIO,
  TYPO_DEFAULTS,
  detectTypoHeadings,
  locateOutlineChapters,
  readOutlineWithPages,
  readTypographyLines,
  restoreOutlineTitles,
  rewriteLocatedHeadings,
  selectOutlineChapters,
  type OutlinePageEntry,
  type TypoLine,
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

  describe('null-page entries with a contents page', () => {
    const toc = ['Contents\nThe Road\nThe Letter\nHome\nThe End Of It', 'The Road\nBody one.', 'The Letter\nBody two.', 'Home\nBody three.', 'The End Of It\nBody four.'];
    const tocText = toc.map((p) => p + '\n\n').join('');
    const tocStarts: number[] = [];
    toc.reduce((acc, p) => (tocStarts.push(acc), acc + p.length + 2), 0);
    const titles = ['The Road', 'The Letter', 'Home', 'The End Of It'];

    it('locates nothing for an all-null outline, so it falls back instead of matching the contents page', () => {
      const { located, ratio } = locateOutlineChapters(titles.map((t) => e(t, null)), tocText, tocStarts);
      expect(located).toEqual([]);
      expect(ratio).toBeLessThan(OUTLINE_TRUST_RATIO);
    });

    it('does not let a null first entry start the chain on the contents page', () => {
      const { located } = locateOutlineChapters(
        [e('The Road', null), e('The Letter', 2), e('Home', 3), e('The End Of It', 4)],
        tocText,
        tocStarts,
      );
      expect(located.map((l) => l.title)).toEqual(['The Letter', 'Home', 'The End Of It']);
      expect(located.every((l) => l.lineStart >= tocStarts[2])).toBe(true);
    });
  });

  describe('a contents list that shares a page with the stories (#6074 review)', () => {
    const startsOf = (pages: string[]): number[] => {
      const starts: number[] = [];
      pages.reduce((acc, p) => (starts.push(acc), acc + p.length + 2), 0);
      return starts;
    };
    const bodyAfter = (text: string, l: { lineEnd: number }): string => text.slice(l.lineEnd + 1).trimStart();

    it('skips the contents lines on a destination page and locates each story heading', () => {
      const pages = [
        'Contents\nThe Road\nThe Letter\nHome\nThe End Of It\n\nThe Road\nAnna walked to town in the rain.\nShe met no one.\n\nThe Letter\nDear Anna, it said.\nShe folded it away.',
        'Home\nShe slept.',
        'The End Of It\nIt ended.',
      ];
      const text = pages.map((p) => p + '\n\n').join('');
      const { located, ratio } = locateOutlineChapters(
        [e('The Road', 0), e('The Letter', 0), e('Home', 1), e('The End Of It', 2)],
        text,
        startsOf(pages),
      );
      expect(ratio).toBe(1);
      expect(located.map((l) => l.title)).toEqual(['The Road', 'The Letter', 'Home', 'The End Of It']);
      expect(bodyAfter(text, located[0])).toMatch(/^Anna walked to town/);
      expect(bodyAfter(text, located[1])).toMatch(/^Dear Anna/);
      expect(bodyAfter(text, located[2])).toMatch(/^She slept/);
    });

    it('does not let null entries after a map page match the contents lines', () => {
      const pages = [
        'Map of the Realm\nContents\nThe Road\nThe Letter\nHome',
        'The Road\nAnna walked.',
        'The Letter\nDear Anna.',
        'Home\nShe slept.',
      ];
      const text = pages.map((p) => p + '\n\n').join('');
      const { located, ratio } = locateOutlineChapters(
        [e('Map of the Realm', 0), e('The Road', null), e('The Letter', null), e('Home', null)],
        text,
        startsOf(pages),
      );
      expect(ratio).toBe(1);
      expect(bodyAfter(text, located[1])).toMatch(/^Anna walked/);
      expect(bodyAfter(text, located[2])).toMatch(/^Dear Anna/);
      expect(bodyAfter(text, located[3])).toMatch(/^She slept/);
    });

    it('skips contents rows that carry a byline between them (#6074 pass 3)', () => {
      const pages = [
        'Contents\nThe Road\nby Jane Doe\nThe Letter\nby John Roe\nHome\nby Ann Poe\n\nThe Road\nby Jane Doe\nAnna walked to town in the rain.\n\nThe Letter\nby John Roe\nDear Anna, it said.',
        'Home\nby Ann Poe\nShe slept.',
      ];
      const text = pages.map((p) => p + '\n\n').join('');
      const { located, ratio } = locateOutlineChapters([e('The Road', 0), e('The Letter', 0), e('Home', 1)], text, startsOf(pages));
      expect(ratio).toBe(1);
      expect(bodyAfter(text, located[0])).toMatch(/^by Jane Doe\nAnna walked/);
      expect(bodyAfter(text, located[1])).toMatch(/^by John Roe\nDear Anna/);
    });

    it('skips contents rows that carry a page number line between them (#6074 pass 3)', () => {
      const pages = [
        'Contents\nThe Road\n1\nThe Letter\n1\nHome\n2\n\nThe Road\nAnna walked to town in the rain.\n\nThe Letter\nDear Anna, it said.',
        'Home\nShe slept.',
      ];
      const text = pages.map((p) => p + '\n\n').join('');
      const { located, ratio } = locateOutlineChapters([e('The Road', 0), e('The Letter', 0), e('Home', 1)], text, startsOf(pages));
      expect(ratio).toBe(1);
      expect(bodyAfter(text, located[0])).toMatch(/^Anna walked/);
      expect(bodyAfter(text, located[1])).toMatch(/^Dear Anna/);
    });

    it('locates a non-keyword part title set directly above a chapter heading (#6074 pass 3)', () => {
      const names = ['The Road', 'The Gate', 'The Hill', 'The Well', 'Winter', 'The Letter', 'The Barn', 'The Lake', 'The Mill', 'The End Of It'];
      const pages = names.map((n) => `${n}\nStory of ${n.toLowerCase()} goes on at some length here.`);
      pages[4] = 'Winter\nThe Letter\nDear Anna, it said, and she folded it away.';
      pages.splice(5, 1);
      const text = pages.map((p) => p + '\n\n').join('');
      const entries = ['The Road', 'The Gate', 'The Hill', 'The Well', 'Winter', 'The Letter', 'The Barn', 'The Lake', 'The Mill', 'The End Of It'].map((n, i) =>
        e(n, i < 5 ? i : i - 1),
      );
      const { located, ratio } = locateOutlineChapters(entries, text, startsOf(pages));
      expect(ratio).toBe(1);
      expect(located.map((l) => l.title)).toContain('Winter');
      expect(located.map((l) => l.title)).toContain('The Letter');
    });

    it('locates nothing when the titles occur only in the contents list', () => {
      const pages = ['Contents\nThe Road\nThe Letter\nHome\n\nOnce upon a time.'];
      const text = pages[0] + '\n\n';
      const { located, ratio } = locateOutlineChapters([e('The Road', 0), e('The Letter', 0), e('Home', 0)], text, [0]);
      expect(located).toEqual([]);
      expect(ratio).toBeLessThan(OUTLINE_TRUST_RATIO);
    });
  });
});

describe('locate then rewrite keeps body text (#6074 review)', () => {
  const pageStartsOf = (pages: string[]): number[] => {
    const starts: number[] = [];
    pages.reduce((acc, p) => (starts.push(acc), acc + p.length + 2), 0);
    return starts;
  };

  it('prefers the exact heading over an earlier body line that starts with the title', () => {
    const pages = [
      'The Road\nShe walked.',
      'the letter was still on the table when she came back, unread.\nShe left.\n\nThe Letter\nDear Anna.',
      'Home\nShe slept.',
    ];
    const text = pages.map((p) => p + '\n\n').join('');
    const { located, ratio } = locateOutlineChapters([e('The Road', 0), e('The Letter', 1), e('Home', 2)], text, pageStartsOf(pages));
    expect(ratio).toBe(1);
    expect(text.slice(located[1].lineStart, located[1].lineEnd)).toBe('The Letter');
    const out = rewriteLocatedHeadings(text, located);
    expect(out).toContain('the letter was still on the table when she came back, unread.');
    expect(out).toContain('Chapter 2: The Letter');
  });

  it('keeps the body line when only a prefix match exists', () => {
    const pages = ['Rain came early that year, and the river rose.\nIt flooded.'];
    const text = pages[0] + '\n\n';
    const { located } = locateOutlineChapters([e('Rain', 0)], text, pageStartsOf(pages));
    expect(located).toHaveLength(1);
    const out = rewriteLocatedHeadings(text, located);
    expect(out).toContain('Chapter 1: Rain');
    expect(out).toContain('Rain came early that year, and the river rose.');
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

  it('leaves a located line that is already a chapter label as it is', () => {
    const pages = ['Copyright 2020. All rights reserved.', 'CHAPTER I\nIt began.', 'CHAPTER II\nIt went on.'];
    const text = pages.map((p) => p + '\n\n').join('');
    const starts = pages.reduce<number[]>((acc, _p, i) => (acc.push(i === 0 ? 0 : acc[i - 1] + pages[i - 1].length + 2), acc), []);
    const { located } = locateOutlineChapters([e('CHAPTER I', 1), e('CHAPTER II', 2)], text, starts);
    expect(located).toHaveLength(2);
    const out = rewriteLocatedHeadings(text, located);
    expect(out).toBe(text);
    expect(out).not.toContain('Chapter 1: CHAPTER I');
  });
});

describe('an outline title too long to be a heading (#6074 pass 3)', () => {
  it('is not located, so no narrated Chapter N line lands in the previous chapter', () => {
    const long = 'On the Necessity of Walking to Town in the Rain When Nobody Else Will and What Came of It for Anna and Her Sister';
    expect(long.length).toBeGreaterThan(105);
    const pages = ['The Road\nAnna walked.', `${long}\nShe went anyway.`, 'Home\nShe slept.'];
    const text = pages.map((p) => p + '\n\n').join('');
    const starts = pages.reduce<number[]>((acc, _p, i) => (acc.push(i === 0 ? 0 : acc[i - 1] + pages[i - 1].length + 2), acc), []);
    const { located, ratio } = locateOutlineChapters([e('The Road', 0), e(long, 1), e('Home', 2)], text, starts);
    expect(located.map((l) => l.title)).toEqual(['The Road', 'Home']);
    expect(ratio).toBeLessThan(OUTLINE_TRUST_RATIO);
    const parsed = parseText(rewriteLocatedHeadings(text, located), { format: 'plaintext', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });
    expect(parsed.chapters.map((c) => c.body).join('\n')).not.toMatch(/Chapter 2:/);
  });
});

describe('restoreOutlineTitles (#6074 review)', () => {
  const run = (pages: string[], entries: OutlinePageEntry[]) => {
    const text = pages.map((p) => p + '\n\n').join('');
    const starts = pages.reduce<number[]>((acc, _p, i) => (acc.push(i === 0 ? 0 : acc[i - 1] + pages[i - 1].length + 2), acc), []);
    const { located, ratio } = locateOutlineChapters(entries, text, starts);
    expect(ratio).toBe(1);
    const rewritten = rewriteLocatedHeadings(text, located);
    const parsed = parseText(rewritten, { format: 'plaintext', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });
    return restoreOutlineTitles(parsed.chapters, text, located).map((c) => c.title);
  };

  it('keeps every title on its own chapter when a title-only page is dropped and front matter is added', () => {
    const titles = run(
      ['My Book\nCopyright 2020. All rights reserved.', 'The Road\nShe walked a long way home.', 'The Letter\nDear Anna, it came.', 'Home\nShe slept at last.', 'The End'],
      [e('The Road', 1), e('The Letter', 2), e('Home', 3), e('The End', 4)],
    );
    expect(titles).toHaveLength(4);
    expect(titles.slice(1)).toEqual(['The Road', 'The Letter', 'Home']);
    expect(titles[0]).not.toBe('The Road');
  });

  it('locates both headings around a title-only part-divider page (a page break is a real boundary)', () => {
    const titles = run(
      ['My Book\nCopyright 2020. All rights reserved.', 'The Road\nShe walked a long way home.', 'Part Two', 'The Letter\nDear Anna, it came.', 'Home\nShe slept at last.'],
      [e('The Road', 1), e('Part Two', 2), e('The Letter', 3), e('Home', 4)],
    );
    expect(titles.slice(-3)).toEqual(['The Road', 'The Letter', 'Home']);
    expect(titles[0]).not.toBe('The Road');
  });

  it('restores outline titles that end in punctuation (#6074 pass 3)', () => {
    expect(
      run(
        ['Chapter One\nWho Killed Anna?\nShe asked.', 'Chapter Two\nRun!\nShe ran.', 'Chapter Three\nThe End (Almost)\nShe stopped.'],
        [e('Who Killed Anna?', 0), e('Run!', 1), e('The End (Almost)', 2)],
      ),
    ).toEqual(['Who Killed Anna?', 'Run!', 'The End (Almost)']);
  });

  it('restores punctuated titles of headings with no Chapter N line above them (#6074 pass 3)', () => {
    expect(
      run(
        ['Who Killed Anna?\nShe asked.', 'Mr. Smith Goes to Town...\nHe went.', 'Home\nShe slept.'],
        [e('Who Killed Anna?', 0), e('Mr. Smith Goes to Town...', 1), e('Home', 2)],
      ),
    ).toEqual(['Who Killed Anna?', 'Mr. Smith Goes to Town...', 'Home']);
  });

  it('titles a bare-numeral outline with the numerals (#6074 pass 3)', () => {
    const titles = run(
      ['My Book\nCopyright 2020. All rights reserved.', '1\nShe walked a long way home.', '2\nDear Anna, it came.', '3\nShe slept at last.'],
      [e('1', 1), e('2', 2), e('3', 3)],
    );
    expect(titles.slice(-3)).toEqual(['1', '2', '3']);
  });

  it('titles a roman-numeral outline with the numerals (#6074 pass 3)', () => {
    const titles = run(
      ['My Book\nCopyright 2020. All rights reserved.', 'I\nShe walked a long way home.', 'II\nDear Anna, it came.', 'III\nShe slept at last.'],
      [e('I', 1), e('II', 2), e('III', 3)],
    );
    expect(titles.slice(-3)).toEqual(['I', 'II', 'III']);
  });

  it('still restores titles one-to-one, and leaves a kept chapter label alone', () => {
    expect(
      run(['The Road\nShe walked.', 'The Letter\nDear Anna.', 'Home\nShe slept.'], [e('The Road', 0), e('The Letter', 1), e('Home', 2)]),
    ).toEqual(['The Road', 'The Letter', 'Home']);
    expect(
      run(['CHAPTER I\nIt began.', 'The Letter\nDear Anna.'], [e('CHAPTER I', 0), e('The Letter', 1)]),
    ).toEqual(['CHAPTER I', 'The Letter']);
  });
});

const BODY = 11;
const HEAD = 16.5;
let yCursor = 700;
const ln = (text: string, o: { size?: number; bold?: boolean; y?: number } = {}): TypoLine => ({
  text,
  size: o.size ?? BODY,
  bold: o.bold ?? false,
  y: o.y ?? (yCursor -= 15),
});
const prose = (n: number, tag = 'tide'): TypoLine[] =>
  Array.from({ length: n }, (_, i) => ln(`The harbour clerk counted ${tag} lamps along the quay, line ${i + 1}.`));
const big = (t: string): TypoLine => ln(t, { size: HEAD, bold: true });
const boldLine = (t: string): TypoLine => ln(t, { bold: true });
const titles = (pages: TypoLine[][]): string[] => detectTypoHeadings(pages).map((h) => h.text);

describe('readTypographyLines (#6074)', () => {
  it('reads larger bold chapter headings and body-size notes (typo-notes fixture)', async () => {
    const pages = await readTypographyLines(new Uint8Array(load('structure-typo-notes.pdf')));
    const lines = pages.flat();
    const heads = lines.filter((l) => l.size > 14);
    expect(heads.map((l) => l.text)).toEqual([
      'The Lantern Road',
      'A Letter From the Coast',
      'Salt and Copper',
      'The Night Ferry',
      'Notes',
    ]);
    for (const h of heads) {
      expect(h.bold).toBe(true);
      expect(h.size).toBeCloseTo(16.5, 1);
    }
    const body = lines.filter((l) => l.size <= 14);
    expect(body.length).toBeGreaterThan(50);
    for (const l of body) {
      expect(l.bold).toBe(false);
      expect(l.size).toBeCloseTo(11, 1);
    }
  });

  it('reads section-number lines at body size and not bold (typo-sections fixture)', async () => {
    const pages = await readTypographyLines(new Uint8Array(load('structure-typo-sections.pdf')));
    const lines = pages.flat();
    const numerals = lines.filter((l) => /^\d+$/.test(l.text));
    expect(numerals.length).toBeGreaterThanOrEqual(2);
    for (const l of numerals) {
      expect(l.bold).toBe(false);
      expect(l.size).toBeCloseTo(11, 1);
    }
    expect(lines.filter((l) => l.size > 14)).toHaveLength(4);
  });
});

describe('detectTypoHeadings (#6074)', () => {
  it('finds size-ratio headings', () => {
    const pages = [[big('The Tide'), ...prose(8)], [...prose(4), big('The Reef'), ...prose(4)]];
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('finds a bold-only heading at body size on its own line', () => {
    const pages = [[boldLine('The Tide'), ...prose(8)], [...prose(4), boldLine('The Reef'), ...prose(4)]];
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('does not read a bold inline sentence as a heading', () => {
    const pages = [
      [big('The Tide'), ...prose(3), boldLine('She said it twice and meant it.'), ...prose(3)],
      [boldLine('Three bold lines in a row'), boldLine('are one bold paragraph.'), ...prose(3), big('The Reef'), ...prose(4)],
    ];
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('excludes a running head repeated on every page', () => {
    const page = (n: number, head?: string): TypoLine[] => [
      boldLine('THE LANTERN ROAD'),
      ...(head ? [big(head)] : []),
      ...prose(5, `p${n}`),
    ];
    const pages = [page(1, 'The Tide'), page(2), page(3, 'The Reef'), page(4), page(5)];
    for (const p of pages) p[0].y = 760;
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('excludes a page-number footer', () => {
    const pages = [1, 2, 3, 4, 5].map((n) => [
      ...(n === 1 ? [big('The Tide')] : n === 4 ? [big('The Reef')] : []),
      ...prose(5, `p${n}`),
      ln(`${n}`, { bold: true, y: 30 }),
    ]);
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('returns [] for a single heading', () => {
    expect(titles([[big('The Tide'), ...prose(8)], prose(5)])).toEqual([]);
  });

  it('exposes calibration defaults', () => {
    expect(TYPO_DEFAULTS.sizeRatio).toBe(1.2);
    expect(TYPO_DEFAULTS.runningPages).toBe(0.3);
  });

  it('finds exactly the 5 and the 4 true headings on the typo fixtures', async () => {
    const notes = await readTypographyLines(new Uint8Array(load('structure-typo-notes.pdf')));
    expect(titles(notes)).toEqual(['The Lantern Road', 'A Letter From the Coast', 'Salt and Copper', 'The Night Ferry', 'Notes']);
    const sections = await readTypographyLines(new Uint8Array(load('structure-typo-sections.pdf')));
    expect(titles(sections)).toEqual(['The Lantern Road', 'A Letter From the Coast', 'Salt and Copper', 'The Night Ferry']);
  });
});

describe('detectTypoHeadings: titled numbered headings (#6074, scope from #6063)', () => {
  const chapterBody = (): TypoLine[] => prose(14);
  const numberedChapters = (n: number, listAt?: { chapter: number; items: number }): TypoLine[][] =>
    Array.from({ length: n }, (_, i) => [
      boldLine(`${i + 1}. ${['Salt Road', 'Stone Harbor', 'Low Tide', 'Red Sail', 'Cold Quay', 'Long Net', 'Dry Dock', 'Last Light'][i]}`),
      ...chapterBody(),
      ...(listAt && listAt.chapter === i + 1
        ? Array.from({ length: listAt.items }, (_, k) => ln(`${k + 1}. Buy item ${k + 1}`))
        : []),
    ]);

  it('reads `N. Title` bold lines as chapters', () => {
    expect(titles(numberedChapters(8))).toEqual([
      '1. Salt Road', '2. Stone Harbor', '3. Low Tide', '4. Red Sail', '5. Cold Quay', '6. Long Net', '7. Dry Dock', '8. Last Light',
    ]);
  });

  it('keeps 6 word-titled chapters, not their restarting numbered sections (6, not 25)', () => {
    const pages = Array.from({ length: 6 }, (_, c) => [
      big(`Chapter ${['One', 'Two', 'Three', 'Four', 'Five', 'Six'][c]}: Harbor ${c}`),
      ...[1, 2, 3, 4].flatMap((k) => [boldLine(`${k}. Section ${k}`), ...prose(10, `c${c}s${k}`)]),
    ]);
    expect(detectTypoHeadings(pages)).toHaveLength(6);
  });

  it('stops at the Notes heading: 8 chapters, not 28', () => {
    const pages = numberedChapters(8);
    pages.push([
      big('Notes'),
      ...Array.from({ length: 20 }, (_, k) => [boldLine(`${k + 1}. See the discussion of the harbor records`), ln('in the second volume of the register.')]).flat(),
    ]);
    const out = titles(pages);
    expect(out).toHaveLength(8);
    expect(out[7]).toBe('8. Last Light');
  });

  for (const items of [2, 3, 5]) {
    it(`a ${items}-item numbered list inside one chapter leaves 8 chapters and keeps its text out of the headings`, () => {
      const out = titles(numberedChapters(8, { chapter: 3, items }));
      expect(out).toHaveLength(8);
      expect(out.some((t) => /Buy item/.test(t))).toBe(false);
    });
  }

  it('does not read ten ~1,500-character numbered points in body type as chapters', () => {
    const page = Array.from({ length: 10 }, (_, k) => [ln(`${k + 1}. Point ${k + 1}`), ...prose(20, `pt${k}`)]).flat();
    expect(titles([page])).toEqual([]);
  });

  it('does not read a contents list whose entries carry a two-line blurb as chapters', () => {
    const contents = Array.from({ length: 8 }, (_, k) => [
      boldLine(`${k + 1}. Chapter title ${k + 1}`),
      ln('A short blurb describing what happens in this chapter of the book,'),
      ln('and who is in it, set in plain body type under the entry.'),
    ]).flat();
    const pages = [contents, ...numberedChapters(8)];
    const out = titles(pages);
    expect(out).toHaveLength(8);
    expect(out[0]).toBe('1. Salt Road');
  });
});
